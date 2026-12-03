import os
import psycopg
from psycopg.rows import dict_row
from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field
from chaos import chaos

DB = os.environ["DATABASE_URL"]
app = FastAPI(title="orders", dependencies=[Depends(chaos)])


def db():
    return psycopg.connect(DB, row_factory=dict_row)


@app.on_event("startup")
def init():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS orders (
            id SERIAL PRIMARY KEY,
            product_id INT NOT NULL,
            quantity INT NOT NULL,
            amount NUMERIC(10,2) NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING',
            created_at TIMESTAMPTZ DEFAULT now())""")


class OrderIn(BaseModel):
    product_id: int
    quantity: int = Field(gt=0)
    amount: float = Field(gt=0)


class StatusIn(BaseModel):
    status: str = Field(pattern="^(PENDING|APPROVED|CANCELLED)$")


@app.post("/orders", status_code=201)
def create(o: OrderIn):
    with db() as c:
        return c.execute("INSERT INTO orders (product_id, quantity, amount) VALUES (%s,%s,%s) RETURNING *",
                         (o.product_id, o.quantity, o.amount)).fetchone()


@app.get("/orders")
def list_orders():
    with db() as c:
        return c.execute("SELECT * FROM orders ORDER BY id").fetchall()


@app.get("/orders/{order_id}")
def get(order_id: int):
    with db() as c:
        row = c.execute("SELECT * FROM orders WHERE id=%s", (order_id,)).fetchone()
    if not row:
        raise HTTPException(404, "order not found")
    return row


@app.patch("/orders/{order_id}")
def set_status(order_id: int, s: StatusIn):
    with db() as c:
        row = c.execute("UPDATE orders SET status=%s WHERE id=%s RETURNING *", (s.status, order_id)).fetchone()
    if not row:
        raise HTTPException(404, "order not found")
    return row
