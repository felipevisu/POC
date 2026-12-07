"""LoanWorkflow: the workflow IS the agent. Deterministic code only; all I/O goes through activities."""
import asyncio
import json
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError

with workflow.unsafe.imports_passed_through():
    from activities import call_llm, disburse, evaluate_credit, evaluate_document, identify_customer, simulate_loan

FINAL = {"REJECTED", "EXPIRED", "DISBURSED"}
MAX_STEPS = 10  # tool round-trips per agent turn, so a confused model can't loop forever

# LLM: keep retrying (429, 5xx, bad key): the conversation just waits until the API is back
LLM = dict(start_to_close_timeout=timedelta(minutes=3),
           retry_policy=RetryPolicy(initial_interval=timedelta(seconds=2), maximum_interval=timedelta(seconds=30)))
# tool the agent calls while chatting: give up after 3 tries and let the agent tell the customer
TOOL = dict(start_to_close_timeout=timedelta(seconds=15), retry_policy=RetryPolicy(maximum_attempts=3))
# step of the business flow: retry until the service is back
STEP = dict(start_to_close_timeout=timedelta(seconds=15),
            retry_policy=RetryPolicy(initial_interval=timedelta(seconds=1), maximum_interval=timedelta(seconds=10)))


@workflow.defn
class LoanWorkflow:
    def __init__(self) -> None:
        self.status = "CHATTING"
        self.customer: dict | None = None  # set when the agent identifies the customer by CPF
        self.messages: list[dict] = []  # what the LLM sees, exactly as the API returned it
        self.chat: list[dict] = []  # what the screen shows: {"role": customer|agent|event, "text"}
        self.amount = self.term = None
        self.doc_id: str | None = None
        self.document: dict | None = None
        self.offer: dict | None = None
        self.review: bool | None = None
        self.accepted = False
        self.lock = asyncio.Lock()  # one agent turn at a time (customer message vs. system event)

    @workflow.run
    async def run(self, req: dict) -> str:
        expire = timedelta(seconds=req.get("expire_seconds", 300))
        loan_id = workflow.info().workflow_id

        # 1. chat until the agent calls request_document
        await workflow.wait_condition(lambda: self.status != "CHATTING")

        # 2. wait for a valid proof of income
        while True:
            if not await self.wait(lambda: self.doc_id is not None, expire):
                return await self.finish("EXPIRED", "No document was uploaded in time.")
            self.status = "DOC_CHECK"
            self.document = await workflow.execute_activity(evaluate_document, self.doc_id, **LLM)  # the LLM reads it
            if self.document["valid"]:
                break
            self.status, self.doc_id = "WAITING_DOC", None
            await self.event(f"Document rejected: {self.document['reason']} Ask for another one.")

        # 3. the credit rule decides; a human decides the high amounts
        self.status = "ANALYSIS"
        self.offer = await workflow.execute_activity(evaluate_credit, {
            "cpf": self.customer["cpf"], "amount": self.amount, "term": self.term,
            "income": self.document["income"]}, **STEP)
        if self.offer["decision"] == "REVIEW":
            self.status = "REVIEW"
            await self.event("The application went to an analyst for manual review.")
            await workflow.wait_condition(lambda: self.review is not None)
            if not self.review:
                return await self.finish("REJECTED", "The analyst rejected the application.")
        elif self.offer["decision"] == "REJECT":
            return await self.finish("REJECTED", f"Credit rejected: {self.offer['reason']}.")

        # 4. offer: the customer accepts by clicking a button, never through the LLM
        self.status = "OFFERED"
        await self.event(f"Approved: {self.amount} in {self.term} months, monthly rate {self.offer['monthly_rate']:.2%}, "
                         f"installment {self.offer['installment']}. Present it; the customer accepts with the Accept button.")
        if not await self.wait(lambda: self.accepted, expire):
            return await self.finish("EXPIRED", "The offer expired.")

        # 5. disburse: loan_id is the idempotency key, so a retry never pays twice
        await workflow.execute_activity(disburse, {
            "loan_id": loan_id, "cpf": self.customer["cpf"], "amount": self.amount}, **STEP)
        return await self.finish("DISBURSED", f"{self.amount} was sent to the customer's account.")

    # ---- messages from outside ----

    @workflow.update
    async def send_message(self, text: str) -> str:
        return await self.turn(text, "customer")

    @send_message.validator
    def check_message(self, text: str) -> None:
        if self.status in FINAL or not text.strip():
            raise ValueError("conversation closed" if text.strip() else "empty message")

    @workflow.signal
    def document_uploaded(self, doc_id: str) -> None:
        if self.status == "WAITING_DOC":
            self.doc_id = doc_id

    @workflow.signal
    def review_decision(self, approved: bool) -> None:
        if self.status == "REVIEW":
            self.review = approved

    @workflow.update
    def accept_offer(self) -> str:
        self.accepted = True
        return "accepted"

    @accept_offer.validator
    def check_accept(self) -> None:
        if self.status != "OFFERED":
            raise ValueError(f"nothing to accept (status {self.status})")

    @workflow.query
    def get_state(self) -> dict:
        return {"status": self.status, "customer": self.customer, "amount": self.amount, "term": self.term, "document": self.document,
                "offer": self.offer, "chat": self.chat}

    # ---- the agent ----

    async def turn(self, text: str, role: str) -> str:
        """One agent turn: LLM -> tools -> LLM ... until it answers. Every step is an activity, so it is in the history."""
        async with self.lock:
            self.chat.append({"role": role, "text": text})
            self.messages.append({"role": "user", "content": text if role == "customer" else f"[event] {text}"})
            for _ in range(MAX_STEPS):
                r = await workflow.execute_activity(call_llm, self.messages, **LLM)
                self.messages.append({"role": "assistant", "content": r["content"]})
                uses = [b for b in r["content"] if b["type"] == "tool_use"]
                if r["stop_reason"] != "tool_use" or not uses:
                    break
                self.messages.append({"role": "user", "content": [await self.tool(b) for b in uses]})
            reply = "\n".join(b["text"] for b in r["content"] if b["type"] == "text") or "Sorry, I can't help with that."
            self.chat.append({"role": "agent", "text": reply})
            return reply

    async def tool(self, block: dict) -> dict:
        name, args = block["name"], block["input"]
        try:
            result, error = await self.run_tool(name, args), False
        except ActivityError as e:  # service down after 3 tries, or a 4xx such as an unknown CPF
            result, error = str(e.cause), True
        except ValueError as e:  # tool not allowed now
            result, error = str(e), True
        return {"type": "tool_result", "tool_use_id": block["id"], "content": json.dumps(result), "is_error": error}

    async def run_tool(self, name: str, args: dict):
        if name == "identify_customer":
            if self.status != "CHATTING":
                raise ValueError("The customer can't change after the application started.")
            cpf = "".join(c for c in args["cpf"] if c.isdigit())
            self.customer = await workflow.execute_activity(identify_customer, cpf, **TOOL)
            return self.customer
        if self.customer is None:
            raise ValueError("Identify the customer first: ask for their CPF.")
        if name == "simulate_loan":
            return await workflow.execute_activity(simulate_loan, {**args, "cpf": self.customer["cpf"]}, **TOOL)
        if name == "request_document":  # changes workflow state, no I/O: plain workflow code
            if self.status != "CHATTING":
                raise ValueError(f"Not possible now (status {self.status}).")
            self.amount, self.term, self.status = args["amount"], args["term"], "WAITING_DOC"
            return "Application started. Ask the customer to upload a proof of income (image or PDF)."
        raise ValueError(f"Unknown tool {name}")

    async def event(self, text: str) -> None:
        """Something happened in the flow: the agent tells the customer."""
        await self.turn(text, "event")

    async def wait(self, condition, timeout: timedelta) -> bool:
        """Durable timer: False if the time ran out."""
        try:
            await workflow.wait_condition(condition, timeout=timeout)
            return True
        except asyncio.TimeoutError:
            return False

    async def finish(self, status: str, text: str) -> str:
        self.status = status
        if status == "EXPIRED":  # nobody is listening: no need to spend an LLM call
            self.chat.append({"role": "event", "text": text})
        else:
            await self.event(text)
        await workflow.wait_condition(workflow.all_handlers_finished)
        return status
