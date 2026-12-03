# Saga Pattern POC — checkout with and without compensation

Four microservices (each with its own Postgres) and two orchestrators for the same checkout flow:

| | `checkout` (:8105) | `checkout-temporal` (Temporal) |
|---|---|---|
| Orchestration | hand-rolled, in FastAPI | Temporal workflow |
| On failure | stops, **nothing is undone** (shows the inconsistency) | **compensates** completed steps in reverse order |
| Retries | none | up to 3 per step (only for transient errors) |
| How to use it | step-by-step UI at http://localhost:8105 | Temporal UI at http://localhost:8233 |

```mermaid
flowchart LR
    T([Temporal UI / CLI]) -->|start CheckoutWorkflow| S[(Temporal server)]
    S <-->|task queue: checkout| W[checkout-temporal-worker]
    W --> O[orders :8101]
    W --> I[inventory :8102]
    W --> P[payment :8103]
    W --> N[notification :8104]
```

## Run

```bash
docker compose up -d --build
./test.sh          # integration tests; needs a fresh stack: docker compose down -v first
```

Reset all data (stock, orders, payments, Temporal history): `docker compose down -v && docker compose up -d`.

## Temporal saga

```mermaid
flowchart TD
    start([Start Saga]) --> s1[Step 1: create_order]
    s1 -->|Success| s2[Step 2: reserve_stock]
    s2 -->|Success| s3[Step 3: charge_payment]
    s3 -->|Success| s4[Step 4: approve_order<br/><i>retried until it succeeds</i>]
    s4 --> s5[Step 5: notify_customer]
    s5 -->|Success| ok([End: COMPLETED])
    s5 -->|Failure| warn([End: COMPLETED_WITH_WARNINGS])

    s3 -->|Failure| c3[refund_payment]
    s2 -->|Failure| c2[release_stock]
    c3 --> c2
    c2 --> c1[cancel_order]
    c1 --> comp([End: COMPENSATED])
    s1 -->|Failure| failed([End: FAILED])

    classDef step fill:#d3f5d3,stroke:#3fa34d,color:#1f2328
    classDef undo fill:#ffd6e0,stroke:#d6336c,color:#1f2328
    classDef terminal fill:#dde6ff,stroke:#3b5bdb,color:#1f2328
    classDef bad fill:#ffd6d6,stroke:#cf222e,color:#1f2328
    classDef warning fill:#fff3bf,stroke:#9a6700,color:#1f2328
    class s1,s2,s3,s4,s5 step
    class c1,c2,c3 undo
    class start,ok terminal
    class failed,comp bad
    class warn warning
```

Green: steps. Pink: compensations, run in reverse order of the steps that registered them (each compensation is registered just before its step, so a failed step is "undone" too, which is a no-op).

Flow (`checkout-temporal/workflow.py`):

1. `create_order` → order `PENDING` (compensation: `cancel_order`)
2. `reserve_stock` (compensation: `release_stock`)
3. `charge_payment` (compensation: `refund_payment`)
4. `approve_order` → past the point of no return, retried until it succeeds
5. `notify_customer` → if it fails the order stays approved (`COMPLETED_WITH_WARNINGS`)

If step 1–3 fails after its retries, the registered compensations run in reverse order. A compensation with nothing to undo (e.g. refund of a payment that was never charged) counts as done.

Final results: `COMPLETED`, `COMPLETED_WITH_WARNINGS`, `COMPENSATED`, `FAILED` (order could not be created, nothing to undo).

### Start a run from the Temporal UI

1. Open http://localhost:8233 → **Workflows** → **Start Workflow**.
2. Fill in:
   - **Workflow ID**: click **Random UUID**
   - **Task Queue**: `checkout` (a green "Task Queue is Active – 1 Worker" box confirms the worker is up)
   - **Workflow Type**: `CheckoutWorkflow`
   - **Input → Data**: one of the JSON examples below, encoding `json/plain`
3. Click **Start Workflow** (the first click after typing may only leave the editor; click again).
4. Go back to **Workflows** and open the run: **Timeline** charts each step over time (a retried step shows `↻ 2` and is ~1s long: Temporal waits at least ~1s between attempts), **Event History → Compact** lists one row per step with attempts and errors (easiest to read), **Pending Activities** the attempt in progress, **Result** the final status.

Happy path (`{"product_id": 1, "quantity": 1, "amount": 100}`) → `COMPLETED`: the five steps run in order.

![Temporal UI timeline of a completed run: create_order, reserve_stock, charge_payment, approve_order, notify_customer](screenshots/success.png)

Payment fails (`"fail": {"payment": "fail"}`) → `COMPENSATED`: the red bar is the failed `charge_payment`, followed by the compensations in reverse order (`refund_payment`, `release_stock`, `cancel_order`).

![Temporal UI timeline of a compensated run: charge_payment failed in red, then refund_payment, release_stock, cancel_order](screenshots/payment-failure.png)

### Input

| field | meaning |
|---|---|
| `product_id` | `1` keyboard (stock 10), `2` mouse (stock 5), `3` monitor (stock 0) |
| `quantity` | units to reserve |
| `amount` | payment amount; above `1000` the payment is declined (402) |
| `fail` | per service (`orders`, `inventory`, `payment`, `notification`): `"fail"` = 503, permanent, not retried; `"flaky"` = 503 on the 1st attempt, ok on the retry |
| `delay` | seconds to wait before each step (0–5), to follow the run live |

### Input examples

Happy path → `COMPLETED`
```json
{"product_id": 1, "quantity": 1, "amount": 100}
```

Payment fails → `COMPENSATED` (refund has nothing to undo, stock released, order cancelled)
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"payment": "fail"}}
```

Inventory fails → `COMPENSATED` (payment never attempted, order cancelled)
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"inventory": "fail"}}
```

Flaky payment → `COMPLETED` after 2 attempts, nothing undone
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"payment": "flaky"}}
```

Notification fails → `COMPLETED_WITH_WARNINGS` (order stays approved and paid)
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"notification": "fail"}}
```

Payment declined (business rule, not retried) → `COMPENSATED`
```json
{"product_id": 1, "quantity": 1, "amount": 5000}
```

Out of stock (business rule, not retried) → `COMPENSATED`
```json
{"product_id": 3, "quantity": 1, "amount": 100}
```

Order service down → `FAILED`, nothing to undo
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"orders": "fail"}}
```

Slow run to watch retries live (open **Pending Activities** while it runs)
```json
{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"payment": "flaky"}, "delay": 3}
```

### Start a run from the CLI

```bash
docker compose exec temporal temporal workflow execute --address temporal:7233 \
  --type CheckoutWorkflow --task-queue checkout --workflow-id my-run-1 \
  --input '{"product_id": 1, "quantity": 1, "amount": 100, "fail": {"payment": "fail"}}'
```

Or over HTTP: `curl -X POST localhost:8106/checkout -H 'Content-Type: application/json' -d '<input>'`, then `curl localhost:8106/runs/<id>`.

### Check what each service holds

The Temporal UI shows what the workflow did, not the services' data. Use their APIs (Swagger at `/docs`):

```bash
curl localhost:8102/products            # stock
curl localhost:8101/orders/<order_id>   # PENDING / APPROVED / CANCELLED
curl localhost:8103/payments/<order_id> # CHARGED / DECLINED / REFUNDED
```

Try worker recovery: start a run with `"delay": 3`, run `docker compose stop checkout-temporal-worker` mid-run, then `docker compose start checkout-temporal-worker`. The run continues where it stopped.
