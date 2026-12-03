"""API for the Temporal checkout: starts workflows and reads their state. Holds no state itself."""
import asyncio
import os
import uuid
from datetime import timezone
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from temporalio.client import Client
from temporalio.service import RPCError

from activities import COMPENSATIONS, SERVICE, Order
from workflow import CheckoutWorkflow

app = FastAPI(title="checkout-temporal")


@app.on_event("startup")
async def connect():
    for _ in range(30):  # Temporal may still be booting
        try:
            app.state.client = await Client.connect(os.environ["TEMPORAL_ADDRESS"])
            return
        except RuntimeError:
            await asyncio.sleep(1)
    raise RuntimeError("could not reach Temporal")


Service = Literal["orders", "inventory", "payment", "notification"]


class CheckoutReq(BaseModel):
    product_id: int
    quantity: int = Field(gt=0)
    amount: float = Field(gt=0)
    fail: dict[Service, Literal["fail", "flaky"]] = {}
    delay: float = Field(0, ge=0, le=5)


@app.post("/checkout", status_code=202)
async def checkout(req: CheckoutReq):
    wid = f"checkout-{uuid.uuid4()}"
    await app.state.client.start_workflow(CheckoutWorkflow.run, Order(**req.model_dump()),
                                          id=wid, task_queue="checkout")
    return {"id": wid}


@app.get("/runs/{wid}")
async def run_state(wid: str):
    """Rebuilds the run's timeline from the history Temporal already records, so the workflow needs no extra code."""
    client = app.state.client
    decode = client.data_converter.decode
    steps, status = {}, "RUNNING"  # steps: scheduled event id -> log entry
    try:
        async for ev in client.get_workflow_handle(wid).fetch_history_events():
            at = ev.event_time.ToDatetime().replace(tzinfo=timezone.utc).isoformat()
            if ev.HasField("activity_task_scheduled_event_attributes"):
                name = ev.activity_task_scheduled_event_attributes.activity_type.name
                steps[ev.event_id] = {"service": SERVICE[name], "action": name, "ok": None, "status": None,
                                      "detail": None, "attempts": None, "started_at": at, "finished_at": None,
                                      "kind": "compensation" if name in COMPENSATIONS else "step"}
            elif ev.HasField("activity_task_completed_event_attributes"):
                a = ev.activity_task_completed_event_attributes
                res = (await decode(a.result.payloads))[0]
                steps[a.scheduled_event_id].update(ok=True, status=res["status"], detail=res["detail"],
                                                   attempts=res["attempt"], finished_at=at)
            elif ev.HasField("activity_task_failed_event_attributes"):
                a = ev.activity_task_failed_event_attributes
                details = a.failure.application_failure_info.details.payloads
                info = (await decode(details))[0] if details else {}
                steps[a.scheduled_event_id].update(ok=False, status=info.get("status"), attempts=info.get("attempt"),
                                                   detail=info.get("detail", a.failure.message), finished_at=at)
            elif ev.HasField("activity_task_timed_out_event_attributes"):
                a = ev.activity_task_timed_out_event_attributes
                steps[a.scheduled_event_id].update(ok=False, detail="timed out", finished_at=at)
            elif ev.HasField("workflow_execution_completed_event_attributes"):
                status = (await decode(ev.workflow_execution_completed_event_attributes.result.payloads))[0]
            elif ev.HasField("workflow_execution_failed_event_attributes") or \
                    ev.HasField("workflow_execution_terminated_event_attributes") or \
                    ev.HasField("workflow_execution_timed_out_event_attributes"):
                status = "FAILED"
    except RPCError:
        raise HTTPException(404, "run not found")
    log = list(steps.values())
    order_id = next((e["detail"]["id"] for e in log if e["action"] == "create_order" and e["ok"]), None)
    return {"status": status, "order_id": order_id, "log": log}
