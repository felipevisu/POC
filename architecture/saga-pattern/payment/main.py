import os
import psycopg
from psycopg.rows import dict_row
from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field
from chaos import chaos

DB = os.environ["DATABASE_URL"]
LIMIT = 1000  # mock gateway: charges above this are declined, so failures are easy to trigger
app = FastAPI(title="payment", dependencies=[Depends(chaos)])


def db():
    return psycopg.connect(DB, row_factory=dict_row)


@app.on_event("startup")
def init():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS payments (
            order_id INT PRIMARY KEY,
            amount NUMERIC(10,2) NOT NULL,
            status TEXT NOT NULL,
            created_at TIMESTAMPTZ DEFAULT now())""")


class PaymentIn(BaseModel):
    order_id: int
    amount: float = Field(gt=0)


@app.post("/payments", status_code=201)
def charge(p: PaymentIn):
    status = "DECLINED" if p.amount > LIMIT else "CHARGED"
    with db() as c:
        row = c.execute("INSERT INTO payments (order_id, amount, status) VALUES (%s,%s,%s) "
                        "ON CONFLICT (order_id) DO NOTHING RETURNING *", (p.order_id, p.amount, status)).fetchone()
    if not row:
        raise HTTPException(409, "order already has a payment")
    if status == "DECLINED":
        raise HTTPException(402, "payment declined")
    return row


@app.get("/payments")
def list_payments():
    with db() as c:
        return c.execute("SELECT * FROM payments ORDER BY created_at").fetchall()


@app.get("/payments/{order_id}")
def get(order_id: int):
    with db() as c:
        row = c.execute("SELECT * FROM payments WHERE order_id=%s", (order_id,)).fetchone()
    if not row:
        raise HTTPException(404, "payment not found")
    return row


@app.post("/payments/{order_id}/refund")
def refund(order_id: int):
    """Compensation: only a charged payment can be refunded."""
    with db() as c:
        row = c.execute("UPDATE payments SET status='REFUNDED' WHERE order_id=%s AND status='CHARGED' RETURNING *",
                        (order_id,)).fetchone()
    if not row:
        raise HTTPException(409, "no charged payment to refund")
    return row
