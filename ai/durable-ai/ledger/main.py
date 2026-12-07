"""Ledger service: disburses money. Idempotent on loan_id, so a retried activity never pays twice."""
from fastapi import FastAPI
from pydantic import BaseModel, Field

app = FastAPI(title="ledger")

disbursements: dict[str, dict] = {}  # shortcut: in memory, lost on restart; use a DB if the ledger must survive


class Disbursement(BaseModel):
    loan_id: str
    cpf: str
    amount: float = Field(gt=0)


@app.post("/disbursements")
def disburse(d: Disbursement):
    return disbursements.setdefault(d.loan_id, d.model_dump())


@app.get("/disbursements")
def list_disbursements():
    return list(disbursements.values())
