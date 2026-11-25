// The two modes under test. Both get the exact same 4 tools; only how the model reaches them differs.
import { experimental_codeModeTool as codeModeTool } from "@ai-sdk/code-mode";
import { generateText, isStepCount, tool } from "ai";
import { z } from "zod";
import { MONTHS, type Api } from "./backend.ts";

type RunArgs = { api: Api; prompt: string; model: string };

// Output schemas aren't needed for direct calls, but code mode turns them into the TS signatures the model codes against.
const store = z.object({ id: z.string(), name: z.string() });
const salesman = z.object({ id: z.string(), name: z.string(), storeId: z.string() });
const sale = z.object({ productId: z.string(), qty: z.number(), price: z.number() });
const product = z.object({ id: z.string(), name: z.string(), category: z.string() });

export function makeTools(api: Api) {
  return {
    listStores: tool({
      description: "List all stores.",
      inputSchema: z.object({}),
      outputSchema: z.array(store),
      execute: () => api.listStores(),
    }),
    listSalesmen: tool({
      description: "List the salesmen of one store.",
      inputSchema: z.object({ storeId: z.string() }),
      outputSchema: z.array(salesman),
      execute: ({ storeId }) => api.listSalesmen(storeId),
    }),
    getSales: tool({
      description: "Get one salesman's sale rows for a month. Revenue of a row = qty * price.",
      inputSchema: z.object({ salesmanId: z.string(), month: z.enum(MONTHS) }),
      outputSchema: z.array(sale),
      execute: ({ salesmanId, month }) => api.getSales(salesmanId, month),
    }),
    getProduct: tool({
      description: "Get a product's name and category by id.",
      inputSchema: z.object({ productId: z.string() }),
      outputSchema: product,
      execute: ({ productId }) => api.getProduct(productId),
    }),
  };
}

// Traditional: one tool call per round-trip; every result flows through the model's context.
export function runTraditional({ api, prompt, model }: RunArgs) {
  // shortcut: hard cap so a runaway loop can't burn credits; finishReason "stop-condition" in results means raise it
  return generateText({ model, prompt, tools: makeTools(api), stopWhen: isStepCount(150) });
}

// Code mode: the model only sees `code_mode`; it writes a script that calls the 4 tools inside a QuickJS sandbox,
// and only the script's return value comes back into context.
export function runCodeMode({ api, prompt, model }: RunArgs) {
  const tools = {
    code_mode: codeModeTool({
      // Defaults allow 256 nested calls / 30s; the 20-store growth task needs ~330 calls.
      executionPolicy: { timeoutMs: 120_000, maxBridgeRequests: 1_000 },
    }),
    ...makeTools(api),
  };
  return generateText({
    model,
    prompt,
    tools,
    experimental_toolCallers: {
      listStores: ["code_mode"],
      listSalesmen: ["code_mode"],
      getSales: ["code_mode"],
      getProduct: ["code_mode"],
    },
    stopWhen: isStepCount(20), // enough for a few script attempts + the final answer
  });
}

// Self-check (no LLM, no API key): `node modes.ts` runs a hand-written script through the real sandbox at 20 stores.
if (import.meta.main) {
  const assert: typeof import("node:assert").strict = (await import("node:assert")).strict;
  const { experimental_runCodeMode: runCodeMode } = await import("@ai-sdk/code-mode");
  const { createBackend, MAX_STORES } = await import("./backend.ts");
  const { TASKS } = await import("./tasks.ts");
  const { api, data } = createBackend(MAX_STORES);
  const js = `
    const rev = (rows) => rows.reduce((t, s) => t + s.qty * s.price, 0);
    const out = {};
    for (const store of await tools.listStores({})) {
      const men = await tools.listSalesmen({ storeId: store.id });
      const scored = await Promise.all(men.map(async (m) => {
        const [oct, nov] = await Promise.all([
          tools.getSales({ salesmanId: m.id, month: "2026-10" }),
          tools.getSales({ salesmanId: m.id, month: "2026-11" }),
        ]);
        return { m, nov, growth: rev(nov) - rev(oct) };
      }));
      const best = scored.sort((a, b) => b.growth - a.growth)[0];
      const byProduct = {};
      for (const s of best.nov) byProduct[s.productId] = (byProduct[s.productId] ?? 0) + s.qty * s.price;
      const top = Object.entries(byProduct).sort((a, b) => b[1] - a[1]).slice(0, 3);
      out[store.name] = {
        salesman: best.m.name,
        growth: best.growth,
        topProducts: await Promise.all(top.map(async ([id, r]) => ({ product: (await tools.getProduct({ productId: id })).name, revenue: r }))),
      };
    }
    return out;`;
  const result = await runCodeMode({ js, tools: makeTools(api), options: { executionPolicy: { timeoutMs: 120_000, maxBridgeRequests: 1_000 } } });
  assert.deepEqual(result, TASKS.find((t) => t.id === "growth")!.expected(data));
  console.log(`ok — sandbox script matches the growth answer at ${MAX_STORES} stores`);
}
