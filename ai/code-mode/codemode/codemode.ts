import { experimental_codeModeTool as codeModeTool } from "@ai-sdk/code-mode";
import { generateText, isStepCount } from "ai";
import { makeTools } from "./tools.ts";

// baseUrl: where the backend lives; fetch: optional, lets the caller observe backend traffic.
export type RunArgs = { baseUrl: string; fetch?: typeof globalThis.fetch; prompt: string; model: string };

// Code mode: the model only sees `code_mode`; it writes a script that calls the 4 tools inside a QuickJS sandbox,
// and only the script's return value comes back into context.
export function runCodeMode({ baseUrl, fetch, prompt, model }: RunArgs) {
  const tools = {
    code_mode: codeModeTool({
      // Defaults allow 256 nested calls / 30s; the 20-store growth task needs ~330 calls.
      executionPolicy: { timeoutMs: 120_000, maxBridgeRequests: 1_000 },
    }),
    ...makeTools(baseUrl, fetch),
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

// Self-check (no LLM, no API key; needs the backend running at BACKEND_URL):
// `node codemode.ts` runs a hand-written script through the real sandbox at 20 stores, over HTTP.
if (import.meta.main) {
  const assert: typeof import("node:assert").strict = (await import("node:assert")).strict;
  const { experimental_runCodeMode: runCodeMode } = await import("@ai-sdk/code-mode");
  const baseUrl = `${process.env.BACKEND_URL ?? "http://localhost:3000"}/scale/20`;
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
  const result = (await runCodeMode({ js, tools: makeTools(baseUrl), options: { executionPolicy: { timeoutMs: 120_000, maxBridgeRequests: 1_000 } } })) as Record<string, any>;
  const stores = await (await fetch(`${baseUrl}/stores`)).json();
  assert.deepEqual(Object.keys(result).sort(), stores.map((s: any) => s.name).sort());
  for (const r of Object.values(result)) assert.equal(r.topProducts.length, 3);
  console.log("ok — sandbox script ran ~330 HTTP calls and answered for all 20 stores");
}
