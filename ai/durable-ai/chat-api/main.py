"""Chat API: translates HTTP into Temporal calls (start, update, signal, query). No business logic, no state."""
import asyncio
import os
import uuid
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from temporalio.client import Client, WorkflowUpdateFailedError
from temporalio.service import RPCError

app = FastAPI(title="chat-api")
DOCUMENTS = "http://documents:8000"
EXPIRE_SECONDS = int(os.environ.get("EXPIRE_SECONDS", "300"))


@app.on_event("startup")
async def connect():
    for _ in range(30):  # Temporal may still be booting
        try:
            app.state.client = await Client.connect(os.environ["TEMPORAL_ADDRESS"])
            return
        except RuntimeError:
            await asyncio.sleep(1)
    raise RuntimeError("could not reach Temporal")


def loan(loan_id: str):
    return app.state.client.get_workflow_handle(loan_id)


class Message(BaseModel):
    text: str


class Review(BaseModel):
    approved: bool


@app.get("/", response_class=HTMLResponse)
def index():
    return Path(__file__).with_name("index.html").read_text()


@app.post("/loans", status_code=201)
async def start():
    """The customer is unknown here: the agent asks for the CPF in the conversation."""
    loan_id = f"loan-{uuid.uuid4().hex[:8]}"
    await app.state.client.start_workflow("LoanWorkflow", {"expire_seconds": EXPIRE_SECONDS},
                                          id=loan_id, task_queue="loans")
    return {"id": loan_id}


@app.get("/loans/{loan_id}")
async def state(loan_id: str):
    try:
        return await loan(loan_id).query("get_state")
    except RPCError:
        raise HTTPException(404, "loan not found")


@app.post("/loans/{loan_id}/messages")
async def message(loan_id: str, msg: Message):
    """Update: waits for the agent's reply (LLM + tools), then returns it."""
    try:
        return {"reply": await loan(loan_id).execute_update("send_message", msg.text)}
    except WorkflowUpdateFailedError as e:
        raise HTTPException(409, str(e.cause))


@app.post("/loans/{loan_id}/document")
async def document(loan_id: str, request: Request):
    """Stores the file in the documents service, then signals the workflow with the id only."""
    async with httpx.AsyncClient(timeout=10) as c:
        r = await c.post(f"{DOCUMENTS}/documents", content=await request.body(),
                         headers={"content-type": request.headers.get("content-type", "")})
    if r.is_error:
        raise HTTPException(r.status_code, r.json()["detail"])
    await loan(loan_id).signal("document_uploaded", r.json()["id"])
    return r.json()


@app.post("/loans/{loan_id}/accept")
async def accept(loan_id: str):
    try:
        return {"result": await loan(loan_id).execute_update("accept_offer")}
    except WorkflowUpdateFailedError as e:
        raise HTTPException(409, str(e.cause))


@app.post("/loans/{loan_id}/review")
async def review(loan_id: str, req: Review):
    await loan(loan_id).signal("review_decision", req.approved)
    return {"ok": True}
