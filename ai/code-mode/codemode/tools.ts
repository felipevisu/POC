// The 4 tools, as an HTTP client of the backend (contract: backend/openapi.yaml).
// Duplicated in traditional/tools.ts on purpose: each mode is its own project; the contract is what they share.
import { tool } from "ai";
import { z } from "zod";

// Output schemas aren't needed for direct calls, but code mode turns them into the TS signatures the model codes against.
const store = z.object({ id: z.string(), name: z.string() });
const salesman = z.object({ id: z.string(), name: z.string(), storeId: z.string() });
const sale = z.object({ productId: z.string(), qty: z.number(), price: z.number() });
const product = z.object({ id: z.string(), name: z.string(), category: z.string() });

export function makeTools(baseUrl: string, f: typeof fetch = fetch) {
  const get = async (path: string) => {
    const r = await f(baseUrl + path);
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
    return body;
  };
  const id = encodeURIComponent; // ids come from the model
  return {
    listStores: tool({
      description: "List all stores.",
      inputSchema: z.object({}),
      outputSchema: z.array(store),
      execute: () => get("/stores"),
    }),
    listSalesmen: tool({
      description: "List the salesmen of one store.",
      inputSchema: z.object({ storeId: z.string() }),
      outputSchema: z.array(salesman),
      execute: ({ storeId }) => get(`/stores/${id(storeId)}/salesmen`),
    }),
    getSales: tool({
      description: "Get one salesman's sale rows for a month. Revenue of a row = qty * price.",
      inputSchema: z.object({ salesmanId: z.string(), month: z.enum(["2026-10", "2026-11"]) }),
      outputSchema: z.array(sale),
      execute: ({ salesmanId, month }) => get(`/salesmen/${id(salesmanId)}/sales?month=${month}`),
    }),
    getProduct: tool({
      description: "Get a product's name and category by id.",
      inputSchema: z.object({ productId: z.string() }),
      outputSchema: product,
      execute: ({ productId }) => get(`/products/${id(productId)}`),
    }),
  };
}
