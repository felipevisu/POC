// One question, one mode: run it against the backend and measure it. Shared by eval.ts (batch) and chat.ts (UI).
import { runCodeMode } from "@code-mode/codemode";
import { runTraditional, type RunArgs } from "@code-mode/traditional";
import { collectNumbers, grade } from "./grade.ts";
import { BACKEND_URL, type Data } from "./tasks.ts";

export const MODES: Record<string, (args: RunArgs) => Promise<any>> = {
  traditional: runTraditional,
  codeMode: runCodeMode,
};

export type Row = Record<string, any>;
export type TraceItem = { tool: string; input: unknown };

/** `expected` given: the reply is graded. Omitted: free-form question, `pass` is null. Never throws: a crash is a row. */
export async function runOnce(o: { mode: string; scale: number; prompt: string; model: string; data: Data; expected?: unknown }) {
  let backendCalls = 0;
  const countingFetch: typeof fetch = (...a) => (backendCalls++, fetch(...a));
  const row: Row = {};
  let trace: TraceItem[] = [];
  const start = performance.now();
  try {
    const r = await MODES[o.mode]({ baseUrl: `${BACKEND_URL}/scale/${o.scale}`, fetch: countingFetch, prompt: o.prompt, model: o.model });
    const steps: any[] = r.steps;
    trace = steps.flatMap((s) => s.toolCalls.map((c: any) => ({ tool: c.toolName, input: c.input })));
    if (o.expected !== undefined) {
      const d = o.data;
      const known = new Set([...d.stores, ...d.salesmen, ...d.products].flatMap((x) => [x.name, x.id]).concat(d.products.map((p) => p.category)));
      const toolOutputs = steps.flatMap((s) => s.toolResults.map((t: any) => t.output));
      const g = grade(r.text, o.expected, known, collectNumbers(toolOutputs));
      Object.assign(row, { pass: g.pass, ...g.errors });
    } else row.pass = null;
    const costs = steps.map((s) => Number(s.providerMetadata?.gateway?.cost)).filter(Number.isFinite);
    Object.assign(row, {
      seconds: (performance.now() - start) / 1000,
      steps: steps.length,
      backendCalls,
      toolCalls: trace.length,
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
    Object.assign(row, { pass: false, crashed: String(e), seconds: (performance.now() - start) / 1000, backendCalls });
  }
  return { row, trace };
}
