# durable-ai — Durable loan agent with Temporal

Study the **"durable AI agent"** pattern: a loan agent that chats with the customer, evaluates the document they upload, calls services and waits for a human, and **survives a crash without losing the conversation or repeating calls**.

**The idea:** the workflow is the agent. The loop (LLM → tool → LLM) runs in the workflow. Every LLM call and every tool is an **Activity**, so its result is recorded in Temporal's history.

## Architecture

```mermaid
flowchart LR
    U([Customer / Analyst]) --> API[chat-api :8200]
    API -- start / update / signal --> T[(Temporal<br/>UI :8233)]
    T <--> W[worker<br/>workflow + activities]
    W --> LLM[[Anthropic API]]
    W --> CR[credit :8201]
    W --> LG[ledger :8202]
    W --> DC[documents :8203]
    API -. upload .-> DC
```

| Service | Role |
|---|---|
| **chat-api** | Chat page + analyst buttons. Only forwards to Temporal (and the upload to `documents`). |
| **worker** | `LoanWorkflow` + activities, task queue `loans`. Model `claude-opus-5-5`, with server-side fallback to another model if it refuses. |
| **credit** | Customer score and approval rule (`APPROVE`, `REVIEW` or `REJECT`). Fails on demand (`POST /chaos?rate=1`). |
| **ledger** | Disburses the money. Idempotent on `loan_id`. |
| **documents** | Stores the proof of income (image or PDF). chat-api stores the file here, then signals the workflow with the id only. |

The LLM chats, asks for the CPF (`identify_customer`), calls `simulate_loan` and reads the document (extracts the income and says whether it looks valid). The `credit` rule is what uses that income. **Approving and disbursing are not LLM tools.**

## Flow

```mermaid
stateDiagram-v2
    [*] --> CHATTING: agent asks for the CPF
    CHATTING --> WAITING_DOC: agent has amount + term
    WAITING_DOC --> DOC_CHECK: upload (signal)
    WAITING_DOC --> EXPIRED: timer, 5 min
    DOC_CHECK --> ANALYSIS: document ok
    DOC_CHECK --> WAITING_DOC: invalid, ask for another
    ANALYSIS --> OFFERED: APPROVE
    ANALYSIS --> REVIEW: high amount
    ANALYSIS --> REJECTED: REJECT
    REVIEW --> OFFERED: analyst approves (signal)
    REVIEW --> REJECTED: analyst rejects
    OFFERED --> DISBURSED: customer accepts (update)
    OFFERED --> EXPIRED: timer, 5 min
```

## Mapping

| POC thing | Temporal concept |
|---|---|
| Loan application (the agent session) | **Workflow** `LoanWorkflow` |
| Agent loop | `while` loop inside the workflow |
| LLM call | **Activity** `call_llm` (retried on 429/5xx) |
| Agent tool with I/O | **Activity** (`identify_customer`, `simulate_loan`): 3 attempts, then the agent gets an error and tells the customer |
| Agent tool without I/O | Plain workflow code (`request_document` moves `CHATTING` → `WAITING_DOC`) |
| Business step (`evaluate_credit`, `disburse`) | **Activity** retried until the service is back |
| Document upload | **Signal** `document_uploaded` |
| Document evaluation | **Activity** `evaluate_document` (LLM with vision, returns `{valid, income, reason}`) |
| Conversation history | Workflow state (persisted by the event history) |
| Customer message | **Update** `send_message` (returns the agent's reply; validator rejects it once the loan is closed) |
| Customer accepts the offer | **Update** `accept_offer` (validator: only in `OFFERED`) |
| Something happened (document rejected, offer ready...) | `[event]` message to the agent, which tells the customer |
| Analyst decision | **Signal** `review_decision` (human in the loop) |
| Document / offer expires | **Timer** (`wait_condition` with timeout, `EXPIRE_SECONDS`, default 300) |
| Show the conversation on screen | **Query** `get_state` |
| Flaky service | Activity **RetryPolicy** |

## Run

```bash
cp .env.example .env   # then set ANTHROPIC_API_KEY (compose reads .env)
docker compose up -d --build
```

- Chat: http://localhost:8200 → **New loan** → e.g. "Hi, I need 10000 in 12 months. My CPF is 111.111.111-11".
- Test customers (the CPF picks the scenario):

  | CPF | Name | Score | Expect |
  |---|---|---|---|
  | 111.111.111-11 | Ana | 780 | lower rate, approved |
  | 222.222.222-22 | Bruno | 620 | higher rate |
  | 333.333.333-33 | Carla | 400 | always rejected |

- Mock documents to upload are in [`samples/`](samples) (fictitious people and company; regenerate with `python3 samples/make_samples.py`):

  | File | Try with | Expect |
  |---|---|---|
  | `holerite-ana-12000.png` / `.pdf` | Ana, 10000 in 12 months | `OFFERED` |
  | `holerite-ana-12000.png` | Ana, 60000 in 48 months | `REVIEW` (analyst) |
  | `holerite-bruno-6000.png` | Bruno, 10000 in 12 months | `OFFERED`, higher rate |
  | `holerite-bruno-1500-renda-baixa.png` | Bruno, 10000 in 12 months | `REJECTED` (installment above 30% of income) |
  | `holerite-carla-3000.png` | Carla, any amount | `REJECTED` (score) |
  | `holerite-borrado.png`, `cupom-mercado.png` | anyone | document rejected, agent asks for another |
- Temporal UI: http://localhost:8233 → each loan is a workflow `loan-<id>`; every LLM call and tool is an event in its history.
- Workflow tests (all activities mocked, timers skipped): `docker compose run --rm --no-deps worker pytest -q`

Shorter timers to watch expiry: set `EXPIRE_SECONDS=30` in `.env`, then `docker compose up -d chat-api` (applies to new loans).

## Experiments

1. **Kill the worker mid-conversation** (`docker compose kill worker`, send a message, `docker compose start worker`): the agent resumes where it stopped, without calling the LLM again for the steps that had already finished.
2. **`credit` failing** (`curl -X POST "localhost:8201/chaos?rate=1"`): while chatting, the agent says the service is down; during `ANALYSIS` the activity retries in the Temporal UI and the flow continues after `rate=0`.
3. **High amount** (above 50000): the workflow waits for the analyst without holding a process.
4. **Nobody accepts**: the offer expires on its own.
5. **Bad document** (blurry photo, wrong document): the agent explains the problem and waits for a new upload.
6. **Kill the worker during `evaluate_document`**: the activity runs again; the document is not lost because it lives in `documents`, and the workflow only keeps its id.
7. **No API key**: `call_llm` retries forever (Temporal UI → pending activity). Set the key, `docker compose up -d worker`, and the same conversation continues.

## Layout

```
durable-ai/
├── docker-compose.yml   # temporal (dev server + UI), chat-api, worker, credit, ledger, documents
├── chat-api/            # FastAPI + index.html
├── worker/              # workflow.py (the agent), activities.py (LLM + HTTP), worker.py, tests/
├── credit/              # FastAPI
├── documents/           # FastAPI (upload to disk)
├── ledger/              # FastAPI
└── samples/             # mock documents to upload
```

## Results

<img src="./screenshots/loan-agent.png" alt="" />

<img src="./screenshots/web-ui.png" alt="" />