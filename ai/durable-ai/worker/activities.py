"""Activities: everything non-deterministic (LLM, HTTP). Temporal records each result in the workflow history."""
import base64
import json

import anthropic
import httpx
from temporalio import activity
from temporalio.exceptions import ApplicationError

CREDIT, LEDGER, DOCUMENTS = "http://credit:8000", "http://ledger:8000", "http://documents:8000"
MODEL = "claude-opus-5-5"
FALLBACK = dict(betas=["server-side-fallback-2026-07-01"], fallbacks="default")  # on a refusal, the API retries on another model

SYSTEM = """You are a loan agent for a bank. Be brief and friendly, and answer in the customer's language.
First ask for the customer's CPF and call identify_customer.
Then help them choose an amount and a term (months). You can simulate installments.
When the customer has decided on amount and term, call request_document so they can upload a proof of income.
You never approve or reject credit, and you never move money: the bank's rules and analysts do that.
Messages starting with [event] come from the bank's system, not the customer: tell the customer what happened."""

TOOLS = [
    {"name": "identify_customer", "description": "Find the customer by CPF. Returns name and credit score (0-1000).",
     "input_schema": {"type": "object", "properties": {"cpf": {"type": "string"}},
                      "required": ["cpf"], "additionalProperties": False}},
    {"name": "simulate_loan", "description": "Monthly rate and installment for an amount and term. Does not apply for anything.",
     "input_schema": {"type": "object", "properties": {"amount": {"type": "number"}, "term": {"type": "integer"}},
                      "required": ["amount", "term"], "additionalProperties": False}},
    {"name": "request_document",
     "description": "Start the application with the chosen amount and term, and ask the customer for a proof of income.",
     "input_schema": {"type": "object", "properties": {"amount": {"type": "number"}, "term": {"type": "integer"}},
                      "required": ["amount", "term"], "additionalProperties": False}},
]

DOC_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["valid", "income", "reason"],
              "properties": {"valid": {"type": "boolean"}, "income": {"type": "number"}, "reason": {"type": "string"}}}


async def llm(**kwargs):
    """One Messages API call. Bad requests are bugs: fail fast. Anything else (429, 5xx, bad key) is retried by Temporal."""
    try:
        return await anthropic.AsyncAnthropic().beta.messages.create(model=MODEL, max_tokens=16000, **FALLBACK, **kwargs)
    except anthropic.BadRequestError as e:
        raise ApplicationError(str(e), non_retryable=True)


@activity.defn
async def call_llm(messages: list[dict]) -> dict:
    r = await llm(system=SYSTEM, tools=TOOLS, messages=messages)
    # keep every block (thinking included) as plain JSON: it goes back to the API unchanged on the next call
    return {"content": r.model_dump(mode="json", exclude_none=True)["content"], "stop_reason": r.stop_reason}


async def http(method: str, url: str, **kwargs) -> dict:
    async with httpx.AsyncClient(timeout=10) as c:
        r = await c.request(method, url, **kwargs)
    if r.status_code >= 500:
        r.raise_for_status()  # service down: Temporal retries
    if r.status_code >= 400:  # bad input or unknown customer: retrying won't help
        raise ApplicationError(f"{r.status_code} {r.text}", non_retryable=True)
    return r.json()


@activity.defn
async def identify_customer(cpf: str) -> dict:
    return await http("GET", f"{CREDIT}/customers/{cpf}")


@activity.defn
async def simulate_loan(args: dict) -> dict:
    return await http("POST", f"{CREDIT}/simulate", json=args)


@activity.defn
async def evaluate_credit(args: dict) -> dict:
    return await http("POST", f"{CREDIT}/evaluate", json=args)


@activity.defn
async def disburse(args: dict) -> dict:
    return await http("POST", f"{LEDGER}/disbursements", json=args)


@activity.defn
async def evaluate_document(doc_id: str) -> dict:
    """The LLM reads the document and extracts the monthly income. Returns {valid, income, reason}."""
    async with httpx.AsyncClient(timeout=10) as c:
        r = await c.get(f"{DOCUMENTS}/documents/{doc_id}")
    r.raise_for_status()
    media_type = r.headers["content-type"]
    source = {"type": "base64", "media_type": media_type, "data": base64.standard_b64encode(r.content).decode()}
    file_block = {"type": "document" if media_type == "application/pdf" else "image", "source": source}
    res = await llm(output_config={"format": {"type": "json_schema", "schema": DOC_SCHEMA}}, messages=[{
        "role": "user", "content": [file_block, {"type": "text", "text":
            "Is this a proof of income (payslip, income tax return, bank statement showing salary)? "
            "If it is, give the monthly income in the document's currency; if not, or if unreadable, valid=false and income=0. "
            "reason: one short sentence for the customer."}]}])
    if res.stop_reason == "refusal":
        return {"valid": False, "income": 0, "reason": "the document could not be analysed"}
    return json.loads(next(b.text for b in res.content if b.type == "text"))


ALL = [call_llm, identify_customer, simulate_loan, evaluate_credit, disburse, evaluate_document]
