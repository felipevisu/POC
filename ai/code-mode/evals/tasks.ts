// Task suite: from a 1-call control (traditional should win) to fan-out + aggregation (code mode should win).
// Answers are JSON objects keyed by name, so the grader doesn't depend on the order the model lists things in.
// Shapes of the backend's /dataset response (contract: backend/openapi.yaml).
export type Sale = { productId: string; qty: number; price: number };
export type Month = "2026-10" | "2026-11";
export type Data = {
  stores: { id: string; name: string }[];
  salesmen: { id: string; name: string; storeId: string }[];
  products: { id: string; name: string; category: string }[];
  sales: Record<string, Sale[]>; // key: `${salesmanId}:${month}`
};

export const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:3000";
export const MAX_STORES = 20; // mirrors the backend's limit; /scale/21 returns 400
export async function loadDataset(scale: number): Promise<Data> {
  const r = await fetch(`${BACKEND_URL}/scale/${scale}/dataset`).catch((e) => {
    throw new Error(`backend unreachable at ${BACKEND_URL} — start it with \`npm start\` in backend/ (${e.cause?.code ?? e})`);
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`scale ${scale}: ${body.error}`);
  return body;
}

export type Task = { id: string; prompt: (d: Data) => string; expected: (d: Data) => unknown };

const JSON_ONLY = "Reply with ONLY the JSON, no prose, no code fences.";
export const revenue = (rows: Sale[]) => rows.reduce((t, s) => t + s.qty * s.price, 0);
export const salesOf = (d: Data, salesmanIds: string[], month: Month) => salesmanIds.flatMap((id) => d.sales[`${id}:${month}`]);
export const productName = (d: Data, id: string) => d.products.find((p) => p.id === id)!.name;

// Rank descending and refuse ties inside the top n, so every task has exactly one right answer.
function topN<T>(items: T[], score: (x: T) => number, n: number): T[] {
  const ranked = [...items].sort((a, b) => score(b) - score(a));
  for (let i = 0; i < Math.min(n, ranked.length - 1); i++)
    if (score(ranked[i]) === score(ranked[i + 1])) throw new Error(`tie at rank ${i + 1}: answer would be ambiguous`);
  return ranked.slice(0, n);
}
const revenueByProduct = (rows: Sale[]) => {
  const m = new Map<string, number>();
  for (const s of rows) m.set(s.productId, (m.get(s.productId) ?? 0) + s.qty * s.price);
  return [...m];
};

export const TASKS: Task[] = [
  {
    id: "lookup",
    prompt: () => `What are the name and category of product p3?\n${JSON_ONLY}\n{"name": "<name>", "category": "<category>"}`,
    expected: (d) => ({ name: d.products[2].name, category: d.products[2].category }),
  },
  {
    id: "store-total",
    prompt: (d) => `What was the total 2026-11 revenue of the store "${d.stores[0].name}"? Revenue of a sale row = qty * price.\n${JSON_ONLY}\n{"revenue": <number>}`,
    expected: (d) => ({
      revenue: revenue(salesOf(d, d.salesmen.filter((m) => m.storeId === d.stores[0].id).map((m) => m.id), "2026-11")),
    }),
  },
  {
    id: "growth",
    prompt: () => `For each store, find the salesman whose revenue grew the most from 2026-10 to 2026-11 (growth = Nov revenue - Oct revenue),
and list their top 3 products by 2026-11 revenue. Revenue of a sale row = qty * price, summed per product.
${JSON_ONLY}
{"<store name>": {"salesman": "<name>", "growth": <number>, "topProducts": [{"product": "<name>", "revenue": <number>}]}}`,
    expected: (d) =>
      Object.fromEntries(
        d.stores.map((store) => {
          const growth = (id: string) => revenue(salesOf(d, [id], "2026-11")) - revenue(salesOf(d, [id], "2026-10"));
          const [best] = topN(d.salesmen.filter((m) => m.storeId === store.id), (m) => growth(m.id), 1);
          const top = topN(revenueByProduct(salesOf(d, [best.id], "2026-11")), ([, r]) => r, 3);
          return [store.name, { salesman: best.name, growth: growth(best.id), topProducts: top.map(([id, r]) => ({ product: productName(d, id), revenue: r })) }];
        }),
      ),
  },
  {
    id: "top-by-category",
    prompt: () => `Across all stores and salesmen, for each product category, list the top 2 products by total 2026-11 revenue.
Revenue of a sale row = qty * price.
${JSON_ONLY}
{"<category>": [{"product": "<name>", "revenue": <number>}]}`,
    expected: (d) => {
      const all = revenueByProduct(salesOf(d, d.salesmen.map((m) => m.id), "2026-11"));
      const categories = [...new Set(d.products.map((p) => p.category))];
      return Object.fromEntries(
        categories.map((c) => [
          c,
          topN(all.filter(([id]) => d.products.find((p) => p.id === id)!.category === c), ([, r]) => r, 2).map(([id, r]) => ({ product: productName(d, id), revenue: r })),
        ]),
      );
    },
  },
];

// Self-check (needs the backend running): `node tasks.ts` — every task has one unambiguous answer at every scale the eval may use.
if (import.meta.main) {
  for (let n = 1; n <= MAX_STORES; n++) {
    const d = await loadDataset(n);
    for (const t of TASKS) t.expected(d);
  }
  console.log(JSON.stringify(TASKS.find((t) => t.id === "growth")!.expected(await loadDataset(2)), null, 1));
  console.log(`ok — ${TASKS.length} tasks unambiguous at scales 1..${MAX_STORES}`);
}
