"""One activity per operation. All I/O lives here; Temporal retries these on failure."""
import time
from dataclasses import dataclass, field

import httpx
from temporalio import activity
from temporalio.exceptions import ApplicationError

URL = {s: f"http://{s}:8000" for s in ("orders", "inventory", "payment", "notification")}


@dataclass
class Order:
    product_id: int
    quantity: int
    amount: float
    fail: dict[str, str] = field(default_factory=dict)  # service -> "fail" | "flaky"
    delay: float = 0  # pause before each step, so the UI can follow along
    id: int | None = None  # set once the order is created


def http(o: Order, service: str, method: str, path: str, body: dict | None = None,
         inject: bool = True, already_done: tuple[int, ...] = ()) -> dict:
    """inject: apply the order's fail/flaky setting for this service (compensations pass False: they must finish).
    already_done: statuses meaning "nothing to undo", so a compensation is safe to run even if its step never did."""
    attempt = activity.info().attempt
    if attempt == 1:
        time.sleep(o.delay)
    mode = o.fail.get(service, "ok") if inject else "ok"
    fail = mode == "fail" or (mode == "flaky" and attempt == 1)  # flaky: 503 on the 1st attempt, then ok
    try:
        r = httpx.request(method, URL[service] + path, json=body, headers={"X-Fail": "1"} if fail else {}, timeout=5)
        info = {"status": r.status_code, "detail": r.json(), "attempt": attempt}
    except (httpx.HTTPError, ValueError) as e:  # network error / timeout / non-JSON body: retryable
        raise ApplicationError(f"{service} unreachable", {"status": None, "detail": str(e), "attempt": attempt})
    if r.is_success or r.status_code in already_done:
        return info
    # fail fast (no retries) on a business rule (4xx: declined, no stock) and on an injected permanent "fail"
    raise ApplicationError(f"{service} answered {r.status_code}", info,
                           non_retryable=r.status_code < 500 or mode == "fail")


# --- steps ---

@activity.defn
def create_order(o: Order) -> dict:
    return http(o, "orders", "POST", "/orders", {"product_id": o.product_id, "quantity": o.quantity, "amount": o.amount})


@activity.defn
def reserve_stock(o: Order) -> dict:
    return http(o, "inventory", "POST", "/reservations", {"order_id": o.id, "product_id": o.product_id, "quantity": o.quantity})


@activity.defn
def charge_payment(o: Order) -> dict:
    return http(o, "payment", "POST", "/payments", {"order_id": o.id, "amount": o.amount})


@activity.defn
def approve_order(o: Order) -> dict:
    return http(o, "orders", "PATCH", f"/orders/{o.id}", {"status": "APPROVED"})


@activity.defn
def notify_customer(o: Order) -> dict:
    return http(o, "notification", "POST", "/notifications", {"order_id": o.id, "message": "order approved"})


# --- compensations ---

@activity.defn
def cancel_order(o: Order) -> dict:
    return http(o, "orders", "PATCH", f"/orders/{o.id}", {"status": "CANCELLED"}, inject=False)


@activity.defn
def release_stock(o: Order) -> dict:
    return http(o, "inventory", "DELETE", f"/reservations/{o.id}", inject=False, already_done=(404,))  # 404: nothing reserved


@activity.defn
def refund_payment(o: Order) -> dict:
    return http(o, "payment", "POST", f"/payments/{o.id}/refund", inject=False, already_done=(409,))  # 409: nothing charged


ALL = [create_order, reserve_stock, charge_payment, approve_order, notify_customer,
       cancel_order, release_stock, refund_payment]
COMPENSATIONS = {"cancel_order", "release_stock", "refund_payment"}
SERVICE = {"create_order": "orders", "approve_order": "orders", "cancel_order": "orders",
           "reserve_stock": "inventory", "release_stock": "inventory",
           "charge_payment": "payment", "refund_payment": "payment",
           "notify_customer": "notification"}
