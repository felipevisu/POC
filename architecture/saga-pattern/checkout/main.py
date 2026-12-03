"""Checkout: orchestrator (no compensation). Owns no business data, only the saga log in its own DB."""
import os
import time
from datetime import datetime, timezone
from typing import Literal

import httpx
import psycopg
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.responses import FileResponse
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

DB = os.environ["DATABASE_URL"]
URL = {s: f"http://{s}:8000" for s in ("orders", "inventory", "payment", "notification")}
app = FastAPI(title="checkout")


def db():
    return psycopg.connect(DB, row_factory=dict_row)


@app.on_event("startup")
def init():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS sagas (
            id SERIAL PRIMARY KEY,
            order_id INT,
            request JSONB NOT NULL,
            status TEXT NOT NULL,
            log JSONB NOT NULL DEFAULT '[]',
            created_at TIMESTAMPTZ DEFAULT now())""")


Service = Literal["orders", "inventory", "payment", "notification"]


class CheckoutIn(BaseModel):
    product_id: int
    quantity: int = Field(gt=0)
    amount: float = Field(gt=0)
    payment_first: bool = False  # flips step order, to simulate "paid, then inventory failed"
    fail: list[Service] = []      # services that will answer 503 to this saga
    delay: float = Field(0, ge=0, le=5)  # pause per step, so the UI can show it step by step


class Saga:
    """Runs the steps in sequence and stops at the first failure. No compensation, no retries:
    whatever was already done stays done, so the resulting inconsistency is visible."""

    def __init__(self, sid: int, req: CheckoutIn):
        self.sid, self.req, self.log, self.order_id = sid, req, [], None

    def save(self, status="RUNNING"):
        """Persisted after every step, so the UI can poll progress and a crash keeps the log."""
        with db() as c:
            c.execute("UPDATE sagas SET order_id=%s, status=%s, log=%s WHERE id=%s",
                      (self.order_id, status, Jsonb(self.log), self.sid))

    def call(self, service, action, method, path, body=None):
        now = lambda: datetime.now(timezone.utc).isoformat()
        entry = {"service": service, "action": action, "ok": None, "status": None, "detail": None,  # ok=None: running
                 "started_at": now(), "finished_at": None}
        self.log.append(entry)
        self.save()
        time.sleep(self.req.delay)
        headers = {"X-Fail": "1"} if service in self.req.fail else {}
        try:
            r = httpx.request(method, URL[service] + path, json=body, headers=headers, timeout=5)
            entry.update(ok=r.is_success, status=r.status_code, detail=r.json())
        except (httpx.HTTPError, ValueError) as e:  # network error / timeout / non-JSON body
            entry.update(ok=False, detail=str(e))
        entry["finished_at"] = now()
        self.save()
        return entry["ok"], entry["detail"]

    def run(self):
        r = self.req
        ok, order = self.call("orders", "create order", "POST", "/orders",
                              {"product_id": r.product_id, "quantity": r.quantity, "amount": r.amount})
        if not ok:
            return None, "FAILED_ORDERS"
        oid = self.order_id = order["id"]
        steps = {
            "inventory": ("reserve stock", "POST", "/reservations",
                          {"order_id": oid, "product_id": r.product_id, "quantity": r.quantity}),
            "payment": ("charge", "POST", "/payments", {"order_id": oid, "amount": r.amount}),
        }
        for name in (["payment", "inventory"] if r.payment_first else ["inventory", "payment"]):
            if not self.call(name, *steps[name])[0]:
                return oid, f"FAILED_{name.upper()}"
        if not self.call("orders", "approve order", "PATCH", f"/orders/{oid}", {"status": "APPROVED"})[0]:
            return oid, "FAILED_ORDERS"
        if not self.call("notification", "notify", "POST", "/notifications",
                         {"order_id": oid, "message": "order approved"})[0]:
            return oid, "FAILED_NOTIFICATION"
        return oid, "COMPLETED"


def run_saga(saga: Saga):
    _, status = saga.run()
    saga.save(status)


@app.post("/checkout", status_code=202)
def checkout(req: CheckoutIn, bg: BackgroundTasks):
    """Starts the saga in the background; poll GET /sagas/{id} until status != RUNNING."""
    with db() as c:
        row = c.execute("INSERT INTO sagas (request, status) VALUES (%s, 'RUNNING') RETURNING *",
                        (Jsonb(req.model_dump()),)).fetchone()
    # shortcut: a crash mid-saga leaves it RUNNING forever (nothing resumes it); add a resume worker if that matters.
    bg.add_task(run_saga, Saga(row["id"], req))
    return row


@app.get("/sagas")
def sagas():
    with db() as c:
        return c.execute("SELECT * FROM sagas ORDER BY id DESC LIMIT 50").fetchall()


@app.get("/sagas/{saga_id}")
def get_saga(saga_id: int):
    with db() as c:
        row = c.execute("SELECT * FROM sagas WHERE id=%s", (saga_id,)).fetchone()
    if not row:
        raise HTTPException(404, "saga not found")
    return row


@app.get("/orders/{order_id}/state")
def order_state(order_id: int):
    """What each service holds for this order (None = nothing there), to show what a failure left behind."""
    out = {}
    for name, url in [("order", f"orders/orders/{order_id}"), ("reservation", f"inventory/reservations/{order_id}"),
                      ("payment", f"payment/payments/{order_id}"),
                      ("notifications", f"notification/notifications?order_id={order_id}")]:
        svc, path = url.split("/", 1)
        try:
            r = httpx.get(f"{URL[svc]}/{path}", timeout=5)
        except httpx.HTTPError:
            raise HTTPException(502, f"{svc} unavailable")
        out[name] = r.json() if r.is_success else None
    return out


@app.get("/", include_in_schema=False)
def ui():
    return FileResponse("index.html")
