"""LoanWorkflow with every activity mocked: no LLM, no services. Time-skipping makes the 5-minute timers instant.
Run: docker compose run --rm worker pytest -q"""
import asyncio
import uuid

import pytest
from temporalio import activity
from temporalio.client import WorkflowUpdateFailedError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from workflow import LoanWorkflow

calls: list[str] = []


@activity.defn(name="call_llm")
async def fake_llm(messages: list[dict]) -> dict:
    """Scripted model: "cpf X" -> identify_customer, "deal AMOUNT TERM" -> request_document, else it just answers."""
    calls.append("call_llm")
    last = messages[-1]["content"]
    if isinstance(last, str) and last.startswith("cpf"):
        return {"stop_reason": "tool_use", "content": [{"type": "tool_use", "id": "t0", "name": "identify_customer",
                                                         "input": {"cpf": last.split()[1]}}]}
    if isinstance(last, str) and last.startswith("deal"):
        _, amount, term = last.split()
        return {"stop_reason": "tool_use", "content": [{"type": "tool_use", "id": "t1", "name": "request_document",
                                                         "input": {"amount": float(amount), "term": int(term)}}]}
    return {"stop_reason": "end_turn", "content": [{"type": "text", "text": "ok"}]}


@activity.defn(name="identify_customer")
async def fake_identify(cpf: str) -> dict:
    return {"cpf": cpf, "name": "Ana", "score": 780}


@activity.defn(name="evaluate_document")
async def fake_doc(doc_id: str) -> dict:
    return {"valid": doc_id != "bad", "income": 10_000, "reason": "blurry" if doc_id == "bad" else "payslip"}


@activity.defn(name="evaluate_credit")
async def fake_credit(args: dict) -> dict:
    decision = "REVIEW" if args["amount"] > 50_000 else "APPROVE"
    return {"decision": decision, "reason": "", "monthly_rate": 0.015, "installment": 900.0, "total": 10_800.0}


@activity.defn(name="disburse")
async def fake_disburse(args: dict) -> dict:
    calls.append(f"disburse {args['loan_id']}")
    return args


@pytest.fixture
async def env():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="t", workflows=[LoanWorkflow],
                          activities=[fake_llm, fake_identify, fake_doc, fake_credit, fake_disburse]):
            yield env


async def start(env):
    calls.clear()
    return await env.client.start_workflow(LoanWorkflow.run, {"expire_seconds": 300},
                                           id=f"loan-{uuid.uuid4()}", task_queue="t")


async def until(h, check):
    """Poll the query until check(state) is true; the workflow moves on its own between our calls."""
    for _ in range(100):
        state = await h.query(LoanWorkflow.get_state)
        if check(state):
            return state
        await asyncio.sleep(0.05)
    raise AssertionError(f"stuck in {state['status']}")


async def test_happy_path_with_bad_document_first(env):
    h = await start(env)
    await h.execute_update(LoanWorkflow.send_message, "cpf 111.111.111-11")
    assert (await h.query(LoanWorkflow.get_state))["customer"]["cpf"] == "11111111111"  # digits only
    await h.execute_update(LoanWorkflow.send_message, "deal 10000 12")
    await until(h, lambda s: s["status"] == "WAITING_DOC")

    with pytest.raises(WorkflowUpdateFailedError):  # validator: no offer yet
        await h.execute_update(LoanWorkflow.accept_offer)

    await h.signal(LoanWorkflow.document_uploaded, "bad")
    await until(h, lambda s: s["status"] == "WAITING_DOC" and s["document"])  # rejected, asking again
    await h.signal(LoanWorkflow.document_uploaded, "good")
    await until(h, lambda s: s["status"] == "OFFERED")

    await h.execute_update(LoanWorkflow.accept_offer)
    assert await h.result() == "DISBURSED"
    assert calls.count(f"disburse {h.id}") == 1


async def test_high_amount_waits_for_analyst(env):
    h = await start(env)
    await h.execute_update(LoanWorkflow.send_message, "cpf 111.111.111-11")
    await h.execute_update(LoanWorkflow.send_message, "deal 80000 24")
    await h.signal(LoanWorkflow.document_uploaded, "good")
    await until(h, lambda s: s["status"] == "REVIEW")
    await h.signal(LoanWorkflow.review_decision, False)
    assert await h.result() == "REJECTED"


async def test_offer_expires(env):
    h = await start(env)
    await h.execute_update(LoanWorkflow.send_message, "cpf 111.111.111-11")
    await h.execute_update(LoanWorkflow.send_message, "deal 10000 12")
    await h.signal(LoanWorkflow.document_uploaded, "good")
    assert await h.result() == "EXPIRED"  # time-skipping jumps over the 5-minute offer timer
    assert (await h.query(LoanWorkflow.get_state))["chat"][-1]["text"] == "The offer expired."


async def test_tools_need_an_identified_customer(env):
    calls.clear()
    h = await env.client.start_workflow(LoanWorkflow.run, {"expire_seconds": 300}, id=f"loan-{uuid.uuid4()}", task_queue="t")
    await h.execute_update(LoanWorkflow.send_message, "deal 10000 12")
    state = await h.query(LoanWorkflow.get_state)
    assert state["status"] == "CHATTING" and state["customer"] is None
