// Eval runner: every mode x task x scale, N runs each. One JSONL line per run, summary table at the end.
// Usage: npm run eval -- --runs 5 --modes traditional --tasks growth,lookup --scales 2,5,20 --model anthropic/claude-haiku-4.5
import { appendFileSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { createBackend, type Api } from "./backend.ts";
import { collectNumbers, ERROR_TYPES, grade } from "./grade.ts";
import { TASKS } from "./tasks.ts";
import { runCodeMode, runTraditional } from "./modes.ts";

type Runner = (args: { api: Api; prompt: string; model: string }) => Promise<any>;
const MODES: Record<string, Runner> = {
  traditional: runTraditional,
  codeMode: runCodeMode,
};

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
scales.forEach((n) => createBackend(n)); // validates range before spending anything

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

mkdirSync("results", { recursive: true });
const outFile = `results/${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
const total = runs * modes.length * tasks.length * scales.length;
console.log(`${total} runs (${opts.model}) -> ${outFile}`);

type Row = Record<string, any>;
const rows: Row[] = [];
let i = 0;
for (const scale of scales) {
  for (const task of tasks) {
    for (const mode of modes) {
      for (let run = 1; run <= runs; run++) {
        // Fresh backend per run: identical data, no state leaking between runs.
        const { api: rawApi, data } = createBackend(scale);
        let backendCalls = 0;
        const api = Object.fromEntries(Object.entries(rawApi).map(([k, fn]) => [k, (...a: any[]) => (backendCalls++, (fn as any)(...a))])) as Api;
        const known = new Set([...data.stores, ...data.salesmen, ...data.products].flatMap((x) => [x.name, x.id]).concat(data.products.map((p) => p.category)));
        const expected = task.expected(data);
        const row: Row = { mode, task: task.id, scale, run, model: opts.model };
        const start = performance.now();
        try {
          const r = await MODES[mode]({ api, prompt: task.prompt(data), model: opts.model });
          const steps: any[] = r.steps;
          const toolOutputs = steps.flatMap((s) => s.toolResults.map((t: any) => t.output));
          const g = grade(r.text, expected, known, collectNumbers(toolOutputs));
          const costs = steps.map((s) => Number(s.providerMetadata?.gateway?.cost)).filter(Number.isFinite);
          Object.assign(row, {
            pass: g.pass,
            ...g.errors,
            seconds: (performance.now() - start) / 1000,
            steps: steps.length,
            backendCalls,
            toolCalls: steps.reduce((n, s) => n + s.toolCalls.length, 0),
            toolErrors: steps.reduce((n, s) => n + (s.content ?? []).filter((c: any) => c.type === "tool-error").length, 0),
            inputTokens: r.totalUsage.inputTokens ?? 0,
            outputTokens: r.totalUsage.outputTokens ?? 0,
            cachedTokens: r.totalUsage.inputTokenDetails?.cacheReadTokens ?? 0,
            // shortcut: relies on the gateway reporting providerMetadata.gateway.cost; null means it didn't
            costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
            finishReason: r.finishReason,
            reply: r.text,
          });
        } catch (e) {
          // A crashed run is a failed run, not a reason to lose the others.
          Object.assign(row, { pass: false, crashed: String(e), seconds: (performance.now() - start) / 1000 });
        }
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
