// Fake sales backend data. Served over HTTP by server.ts; the modes reach it only through that API.
// Generated from a fixed seed: the same storeCount always yields the same data, so answers are known.

export type Store = { id: string; name: string };
export type Salesman = { id: string; name: string; storeId: string };
export type Product = { id: string; name: string; category: string };
export type Sale = { productId: string; qty: number; price: number };
export const MONTHS = ["2026-10", "2026-11"] as const;
export type Month = (typeof MONTHS)[number];

const PRODUCT_DEFS = [
  ["Laptop", "electronics"], ["Phone", "electronics"], ["Headphones", "electronics"], ["Monitor", "electronics"],
  ["Sofa", "furniture"], ["Desk", "furniture"], ["Chair", "furniture"], ["Lamp", "furniture"],
  ["Sneakers", "apparel"], ["Jacket", "apparel"], ["Backpack", "apparel"], ["Watch", "apparel"],
];
const STORE_NAMES = [
  "Downtown", "Airport", "Mall Norte", "Beachside", "University", "Harbor", "Old Town", "Riverside", "Central Station", "Hillcrest",
  "Lakeview", "Market Square", "Northgate", "Southpark", "West End", "Eastside", "Garden City", "Pine Valley", "Sunset Blvd", "Bayfront",
];
const FIRST = ["Ana", "Bruno", "Carla", "Diego", "Elisa", "Fábio", "Gabi", "Hugo", "Iris", "João", "Karen", "Lucas", "Marta", "Nuno", "Olga", "Paulo"];
const LAST = ["Silva", "Souza", "Lima", "Costa", "Rocha", "Alves", "Gomes", "Pereira", "Ramos", "Dias"];
export const MAX_STORES = STORE_NAMES.length; // 20 stores x 8 salesmen = 160 = FIRST x LAST, so every name is unique

export function createBackend(storeCount = 5) {
  if (!Number.isInteger(storeCount) || storeCount < 1 || storeCount > MAX_STORES) throw new Error(`storeCount must be 1..${MAX_STORES}`);
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

  const products: Product[] = PRODUCT_DEFS.map(([name, category], i) => ({ id: `p${i + 1}`, name, category }));
  const basePrice = Object.fromEntries(products.map((p) => [p.id, Math.round(20 + rand() * 1480)]));
  const stores: Store[] = STORE_NAMES.slice(0, storeCount).map((name, i) => ({ id: `s${i + 1}`, name }));
  const salesmen: Salesman[] = stores.flatMap((s, si) =>
    Array.from({ length: 8 }, (_, i) => {
      const k = si * 8 + i;
      return { id: `m${k + 1}`, name: `${FIRST[k % FIRST.length]} ${LAST[Math.floor(k / FIRST.length)]}`, storeId: s.id };
    }),
  );
  const sales: Record<string, Sale[]> = {}; // key: `${salesmanId}:${month}`
  for (const m of salesmen)
    for (const month of MONTHS)
      sales[`${m.id}:${month}`] = Array.from({ length: 5 + Math.floor(rand() * 11) }, () => {
        const p = pick(products);
        return { productId: p.id, qty: 1 + Math.floor(rand() * 5), price: Math.round(basePrice[p.id] * (0.85 + rand() * 0.3)) };
      });

  const api = {
    async listStores(): Promise<Store[]> {
      return stores;
    },
    async listSalesmen(storeId: string): Promise<Salesman[]> {
      return salesmen.filter((m) => m.storeId === storeId);
    },
    async getSales(salesmanId: string, month: Month): Promise<Sale[]> {
      const rows = sales[`${salesmanId}:${month}`];
      if (!rows) throw new Error(`unknown salesman/month: ${salesmanId} ${month}`);
      return rows;
    },
    async getProduct(productId: string): Promise<Product> {
      const p = products.find((p) => p.id === productId);
      if (!p) throw new Error(`unknown product: ${productId}`);
      return p;
    },
  };
  return { api, data: { stores, salesmen, products, sales } };
}
export type Backend = ReturnType<typeof createBackend>;
export type Api = Backend["api"];
export type Data = Backend["data"];

// Self-check: `node backend.ts`
if (import.meta.main) {
  const assert: typeof import("node:assert").strict = (await import("node:assert")).strict;
  const { api, data } = createBackend(5);
  assert.equal((await api.listStores()).length, 5);
  assert.equal((await api.listSalesmen("s1")).length, 8);
  assert.ok((await api.getSales("m1", "2026-11")).length >= 5);
  assert.equal((await api.getProduct("p1")).name, "Laptop");
  await assert.rejects(api.getProduct("nope"));
  assert.deepEqual(createBackend(5).data, data, "same seed, same data");
  const big = createBackend(MAX_STORES).data.salesmen;
  assert.equal(new Set(big.map((m) => m.name)).size, big.length, "salesman names unique");
  assert.throws(() => createBackend(21));
  console.log(`ok — ${data.salesmen.length} salesmen, ${Object.values(data.sales).flat().length} sale rows`);
}
