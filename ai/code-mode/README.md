# Code Mode vs Traditional Tool Use

## 1. Context

**Traditional tool use:** the model calls one tool, waits for the result, reads it, then decides the next call. Every result goes into the model's context, and the model does any math itself.

**Code mode:** the model gets a single tool, `code_mode`, and writes a script that calls the real tools inside a sandbox. Loops and math run as code, and only the final result comes back to the model.

| | Traditional | Code mode |
|---|---|---|
| Model sees | the 4 tools | 1 tool (`code_mode`) |
| Who does the math | the model | the script |
| What enters the context | every tool result | only the final result |

## 2. Scenario: the salesman problem

A sales company has stores, each store has 8 salesmen, and each salesman has sales for October and November (`revenue = qty * price`).

Answering questions like *"which salesman grew the most in each store?"* means calling a tool for every salesman and month, then adding up and ranking hundreds of numbers. That's where traditional tool use gets slow, expensive and wrong.

## 3. Tools

Both modes get the same 4 tools. Each one calls the backend over HTTP ([`backend/openapi.yaml`](backend/openapi.yaml)).

| Tool | Input | Returns | Endpoint |
|---|---|---|---|
| `listStores` | `{}` | `[{ id, name }]` | `GET /stores` |
| `listSalesmen` | `{ storeId }` | `[{ id, name, storeId }]` | `GET /stores/{storeId}/salesmen` |
| `getSales` | `{ salesmanId, month }` | `[{ productId, qty, price }]` | `GET /salesmen/{salesmanId}/sales?month=2026-11` |
| `getProduct` | `{ productId }` | `{ id, name, category }` | `GET /products/{productId}` |

## 4. Execution and comparison

Model: `claude-haiku-4.5`, 5 stores. Each question ran in both modes at the same time.

### Question 1: a simple lookup

![Question 1](screenshots/question-1.png)

| | Traditional | Code mode |
|---|---|---|
| Result | ✅ PASS | ✅ PASS |
| Time | 2.1s | 2.1s |
| Tokens in | **1,895** | 2,416 |
| Cost | **$0.0023** | $0.0029 |

**A tie.** With only one call there's nothing to loop over, so code mode just adds a slightly bigger prompt.

### Question 2: total revenue of one store

![Question 2](screenshots/question-2.png)

| | Traditional | Code mode |
|---|---|---|
| Result | ❌ FAIL (148,481) | ✅ PASS (189,318) |
| Time | 5.0s | **3.0s** |
| Tokens in | 6,436 | **2,625** |
| LLM tool calls | 10 | **1** |
| Cost | $0.0094 | **$0.0041** |

Traditional got all the right data (10 calls) but **added it up wrong** (`arithmetic_error`). Code mode summed the rows in code, so the number is exact, and it cost less than half.

### Question 3: best salesman growth per store

![Question 3](screenshots/question-3.png)

| | Traditional | Code mode |
|---|---|---|
| Result | ❌ FAIL (37 errors) | ✅ PASS |
| Time | 25.0s | **5.7s** (4× faster) |
| Tokens in | 47,228 | **3,419** (14× fewer) |
| LLM tool calls | 98 | **1** |
| Cost | $0.0769 | **$0.0081** (9× cheaper) |

Traditional had to read about 80 sales lists into its context and compare them in its head. It picked the wrong salesman 17 times and miscalculated 20 numbers. Code mode wrote one script that made 120 backend calls, did all the math in code, and returned only the answer.

### Why code mode wins

The more calls and math a question needs, the bigger the gap. Traditional pays for every result twice (tokens and accuracy). Code mode's cost stays almost flat, because the data never passes through the model.

## How to run

1. Install each project:

```bash
for d in backend traditional codemode evals; do (cd $d && npm install); done
```

2. Set your key in `evals/.env`:

```bash
cp evals/.env.example evals/.env    # then fill in AI_GATEWAY_API_KEY
```

3. Start the backend (terminal 1):

```bash
cd backend && npm start             # http://localhost:3000
```

4. Start the chat (terminal 2) and open http://localhost:3001:

```bash
cd evals && npm run chat
```

Optional, batch eval with an HTML report:

```bash
cd evals && npm run eval -- --runs 3 && npm run report
```
