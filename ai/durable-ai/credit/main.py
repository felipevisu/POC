"""Credit service: customer score, loan pricing and the approval rule. Deterministic: the LLM never decides credit."""
import random

from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

app = FastAPI(title="credit")

CUSTOMERS = {  # seed customers by CPF: good, average and bad score
    "11111111111": {"name": "Ana", "score": 780},
    "22222222222": {"name": "Bruno", "score": 620},
    "33333333333": {"name": "Carla", "score": 400},
}
REVIEW_ABOVE = 50_000  # amounts above this need a human analyst
fail_rate = 0.2  # chaos: share of requests answered with 503


class Loan(BaseModel):
    cpf: str
    amount: float = Field(gt=0)
    term: int = Field(gt=0, le=72)  # months


class Evaluation(Loan):
    income: float = Field(ge=0)  # monthly, read from the customer's document


def chaos():
    if random.random() < fail_rate:
        raise HTTPException(503, "credit is down (chaos)")


def customer(cpf: str) -> dict:
    if cpf not in CUSTOMERS:
        raise HTTPException(404, "no customer with this CPF")
    return {"cpf": cpf, **CUSTOMERS[cpf]}


def price(loan: Loan) -> dict:
    rate = 0.015 if customer(loan.cpf)["score"] >= 700 else 0.025  # monthly
    installment = loan.amount * rate / (1 - (1 + rate) ** -loan.term)  # fixed-installment (Price) formula
    return {"monthly_rate": rate, "installment": round(installment, 2), "total": round(installment * loan.term, 2)}


@app.get("/customers/{cpf}")
def get_customer(cpf: str):
    chaos()
    return customer(cpf)


@app.post("/simulate")
def simulate(loan: Loan):
    chaos()
    return price(loan)


@app.post("/evaluate")
def evaluate(e: Evaluation):
    chaos()
    offer = price(e)
    if customer(e.cpf)["score"] < 500:
        return {"decision": "REJECT", "reason": "score too low", **offer}
    if offer["installment"] > 0.3 * e.income:
        return {"decision": "REJECT", "reason": "installment above 30% of income", **offer}
    if e.amount > REVIEW_ABOVE:
        return {"decision": "REVIEW", "reason": f"amount above {REVIEW_ABOVE}", **offer}
    return {"decision": "APPROVE", "reason": "within policy", **offer}


@app.post("/chaos")
def set_chaos(rate: float = Query(ge=0, le=1)):
    """POST /chaos?rate=1 makes every request fail; rate=0 heals it."""
    global fail_rate
    fail_rate = rate
    return {"fail_rate": fail_rate}
