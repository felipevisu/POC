import os
import psycopg
from psycopg.rows import dict_row
from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field
from chaos import chaos

DB = os.environ["DATABASE_URL"]
app = FastAPI(title="inventory", dependencies=[Depends(chaos)])


def db():
    return psycopg.connect(DB, row_factory=dict_row)


@app.on_event("startup")
def init():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS products (
            id INT PRIMARY KEY, name TEXT NOT NULL, stock INT NOT NULL CHECK (stock >= 0))""")
        c.execute("""CREATE TABLE IF NOT EXISTS reservations (
            order_id INT PRIMARY KEY, product_id INT NOT NULL REFERENCES products(id), quantity INT NOT NULL)""")
        c.execute("""INSERT INTO products VALUES (1,'keyboard',10),(2,'mouse',5),(3,'monitor',0)
                     ON CONFLICT DO NOTHING""")


class ReservationIn(BaseModel):
    order_id: int
    product_id: int
    quantity: int = Field(gt=0)


@app.get("/products")
def products():
    with db() as c:
        return c.execute("SELECT * FROM products ORDER BY id").fetchall()


@app.post("/reservations", status_code=201)
def reserve(r: ReservationIn):
    with db() as c:
        # conditional decrement: atomic, no race between check and update
        if not c.execute("UPDATE products SET stock = stock - %s WHERE id=%s AND stock >= %s RETURNING id",
                         (r.quantity, r.product_id, r.quantity)).fetchone():
            raise HTTPException(409, "insufficient stock or unknown product")
        try:
            c.execute("INSERT INTO reservations VALUES (%s,%s,%s)", (r.order_id, r.product_id, r.quantity))
        except psycopg.errors.UniqueViolation:
            raise HTTPException(409, "order already has a reservation")  # rollback undoes the decrement
    return r


@app.get("/reservations/{order_id}")
def get_reservation(order_id: int):
    with db() as c:
        row = c.execute("SELECT * FROM reservations WHERE order_id=%s", (order_id,)).fetchone()
    if not row:
        raise HTTPException(404, "reservation not found")
    return row


@app.delete("/reservations/{order_id}")
def release(order_id: int):
    """Compensation: give the stock back."""
    with db() as c:
        r = c.execute("DELETE FROM reservations WHERE order_id=%s RETURNING *", (order_id,)).fetchone()
        if not r:
            raise HTTPException(404, "reservation not found")
        c.execute("UPDATE products SET stock = stock + %s WHERE id=%s", (r["quantity"], r["product_id"]))
    return r
