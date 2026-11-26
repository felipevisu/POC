// Chat UI: pick a mode, ask a question (typed or from the bank), see the answer plus what it cost.
// Needs the backend running (BACKEND_URL) and AI_GATEWAY_API_KEY in .env.
// Usage: npm run chat   ->  http://localhost:3001   (CHAT_PORT to change)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { QUESTIONS } from "./questions.ts";
import { MODES, runOnce } from "./run.ts";
import { loadDataset, MAX_STORES } from "./tasks.ts";

const port = Number(process.env.CHAT_PORT ?? 3001);
const model = process.env.CHAT_MODEL ?? "anthropic/claude-haiku-4.5";
const page = readFileSync(new URL("./chat.html", import.meta.url));

const validScale = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_STORES;

async function readJson(req: import("node:http").IncomingMessage) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 20_000) throw new Error("body too large");
  }
  return JSON.parse(body);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  try {
    if (req.method === "GET" && url.pathname === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);

    if (req.method === "GET" && url.pathname === "/api/questions") {
      const scale = Number(url.searchParams.get("scale") ?? 5);
      if (!validScale(scale)) return send(400, { error: `scale must be 1..${MAX_STORES}` });
      const data = await loadDataset(scale);
      return send(200, { model, modes: Object.keys(MODES), questions: QUESTIONS.map((q) => ({ id: q.id, label: q.label, graded: q.graded, why: q.why, prompt: q.prompt(data), expected: q.expected(data) })) });
    }

    if (req.method === "POST" && url.pathname === "/api/ask") {
      const { mode, scale, prompt, questionId } = await readJson(req);
      if (!MODES[mode]) return send(400, { error: `mode must be one of ${Object.keys(MODES)}` });
      if (!validScale(scale)) return send(400, { error: `scale must be 1..${MAX_STORES}` });
      const data = await loadDataset(scale);
      // A bank question is answered with its own prompt, so a graded one is always graded against the right text.
      const q = questionId ? QUESTIONS.find((x) => x.id === questionId) : undefined;
      if (questionId && !q) return send(400, { error: `unknown question: ${questionId}` });
      const text = q ? q.prompt(data) : prompt;
      if (typeof text !== "string" || !text.trim()) return send(400, { error: "prompt is empty" });
      const { row, trace } = await runOnce({ mode, scale, prompt: text, model, data, expected: q?.graded ? q.expected(data) : undefined });
      console.log(`${mode} scale=${scale} ${q?.id ?? "free"}: ${row.crashed ? "CRASH" : row.pass === null ? "answered" : row.pass ? "pass" : "FAIL"} ${row.seconds.toFixed(1)}s`);
      return send(200, { ...row, trace });
    }

    send(404, { error: "no such route" });
  } catch (e) {
    send(500, { error: (e as Error).message });
  }
}).listen(port, () => console.log(`chat on http://localhost:${port} (model ${model})`));
