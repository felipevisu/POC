// Eval runner: every mode x task x scale, N runs each. One JSONL line per run, summary table at the end.
// Needs the backend running (BACKEND_URL, default http://localhost:3000).
// Usage: npm run eval -- --runs 5 --modes traditional --tasks growth,lookup --scales 2,5,20 --model anthropic/claude-haiku-4.5
import { appendFileSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { ERROR_TYPES } from "./grade.ts";
import { MODES, runOnce, type Row } from "./run.ts";
import { loadDataset, TASKS, type Data } from "./tasks.ts";

const { values: opts } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    modes: { type: "string", default: Object.keys(MODES).join(",") },
    tasks: { type: "string", default: TASKS.map((t) => t.id).join(",") },
    scales: { type: "string", default: "5" },
    model: { type: "string", default: process.env.CHAT_MODEL ?? "anthropic/claude-haiku-4.5" },
  },
});
const runs = Number(opts.runs);
const modes = opts.modes.split(",");
const tasks = opts.tasks.split(",").map((id) => TASKS.find((t) => t.id === id) ?? fail(`unknown task: ${id}`));
const scales = opts.scales.split(",").map(Number);
for (const m of modes) if (!MODES[m]) fail(`unknown mode: ${m} (have: ${Object.keys(MODES)})`);
if (!(runs >= 1)) fail("--runs must be >= 1");
// Fetching ground truth up front also checks the backend is up and every scale is valid, before spending anything.
const datasets = new Map<number, Data>();
for (const n of scales) datasets.set(n, await loadDataset(n).catch((e) => fail(e.message)));

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

mkdirSync("results", { recursive: true });
const outFile = `results/${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
const total = runs * modes.length * tasks.length * scales.length;
console.log(`${total} runs (${opts.model}) -> ${outFile}`);

const rows: Row[] = [];
let i = 0;
for (const scale of scales) {
  for (const task of tasks) {
    for (const mode of modes) {
      for (let run = 1; run <= runs; run++) {
        // The backend is read-only and deterministic, so runs can't leak state into each other.
        const data = datasets.get(scale)!;
        const { row: result } = await runOnce({ mode, scale, prompt: task.prompt(data), model: opts.model, data, expected: task.expected(data) });
        const row: Row = { mode, task: task.id, scale, run, model: opts.model, ...result };
        rows.push(row);
        appendFileSync(outFile, JSON.stringify(row) + "\n");
        console.log(`[${++i}/${total}] ${mode} ${task.id} scale=${scale} run=${run}: ${row.crashed ? "CRASH " + row.crashed.slice(0, 120) : row.pass ? "pass" : "FAIL"} ${row.seconds.toFixed(1)}s ${row.inputTokens ?? "-"} in-tok`);
      }
    }
  }
}

// --- Summary: one line per scale x task x mode ---
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const groups = Map.groupBy(rows, (r) => `${r.scale}|${r.task}|${r.mode}`);
const summary = [...groups].map(([key, rs]) => {
  const [scale, task, mode] = key.split("|");
  const ok = rs.filter((r) => !r.crashed);
  const col = (k: string) => ok.map((r) => r[k]);
  const costs = col("costUsd").filter((c) => c != null);
  return {
    scale, task, mode,
    runs: rs.length,
    passRate: `${Math.round((rs.filter((r) => r.pass).length / rs.length) * 100)}%`,
    "inTok p50": pct(col("inputTokens"), 50),
    "inTok p95": pct(col("inputTokens"), 95),
    "outTok p50": pct(col("outputTokens"), 50),
    "sec p50": pct(col("seconds"), 50)?.toFixed(1),
    "sec p95": pct(col("seconds"), 95)?.toFixed(1),
    "steps p50": pct(col("steps"), 50),
    "llmToolCalls p50": pct(col("toolCalls"), 50),
    "backendCalls p50": pct(col("backendCalls"), 50),
    "$ total": costs.length ? +costs.reduce((a, b) => a + b, 0).toFixed(4) : "n/a",
    crashes: rs.length - ok.length,
    capHit: ok.filter((r) => r.finishReason === "stop-condition").length,
    ...Object.fromEntries(ERROR_TYPES.map((t) => [t, ok.reduce((n, r) => n + r[t], 0)])),
  };
});
console.table(summary);
console.log(`raw runs: ${outFile}`);
