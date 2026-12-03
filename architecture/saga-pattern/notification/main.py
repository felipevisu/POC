import os
import psycopg
from psycopg.rows import dict_row
from fastapi import Depends, FastAPI
from pydantic import BaseModel
from chaos import chaos

DB = os.environ["DATABASE_URL"]
app = FastAPI(title="notification", dependencies=[Depends(chaos)])


def db():
    return psycopg.connect(DB, row_factory=dict_row)


@app.on_event("startup")
def init():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS notifications (
            id SERIAL PRIMARY KEY,
            order_id INT NOT NULL,
            message TEXT NOT NULL,
            sent_at TIMESTAMPTZ DEFAULT now())""")


class NotificationIn(BaseModel):
    order_id: int
    message: str


@app.post("/notifications", status_code=201)
def send(n: NotificationIn):
    print(f"[notification] order={n.order_id}: {n.message}", flush=True)  # mock: "sending" = logging
    with db() as c:
        return c.execute("INSERT INTO notifications (order_id, message) VALUES (%s,%s) RETURNING *",
                         (n.order_id, n.message)).fetchone()


@app.get("/notifications")
def list_notifications(order_id: int | None = None):
    with db() as c:
        return c.execute("SELECT * FROM notifications WHERE %(o)s::int IS NULL OR order_id=%(o)s ORDER BY id",
                         {"o": order_id}).fetchall()
