// HTTP API over the in-memory fake backend. Contract: openapi.yaml.
// Usage: npm start                    (PORT=3000, STORES=5)
//        STORES=20 PORT=4000 npm start
// Any route can be prefixed with /scale/{n} to pick 1..20 stores per request (the eval uses this).
import { createServer } from "node:http";
import { createBackend, MONTHS, type Backend, type Month } from "./backend.ts";

export function createApp(defaultStores = 5) {
  const backends = new Map<number, Backend>(); // data is deterministic and read-only, so one per scale is enough
  const backendFor = (n: number) => backends.get(n) ?? backends.set(n, createBackend(n)).get(n)!;

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let p = url.pathname.split("/").filter(Boolean);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (req.method !== "GET") return send(405, { error: "only GET" });
    let stores = defaultStores;
    if (p[0] === "scale") [stores, p] = [Number(p[1]), p.slice(2)];
    let b: Backend;
    try {
      b = backendFor(stores);
    } catch (e) {
      return send(400, { error: (e as Error).message });
    }
    const { api } = b;
    try {
      if (p.length === 1 && p[0] === "dataset") return send(200, b.data);
      if (p.length === 1 && p[0] === "stores") return send(200, await api.listStores());
      if (p.length === 3 && p[0] === "stores" && p[2] === "salesmen") return send(200, await api.listSalesmen(p[1]));
      if (p.length === 3 && p[0] === "salesmen" && p[2] === "sales") {
        const month = url.searchParams.get("month");
        if (!MONTHS.includes(month as Month)) return send(400, { error: `month must be one of ${MONTHS.join(", ")}` });
        return send(200, await api.getSales(p[1], month as Month));
      }
      if (p.length === 2 && p[0] === "products") return send(200, await api.getProduct(p[1]));
      send(404, { error: "no such route" });
    } catch (e) {
      send(404, { error: (e as Error).message }); // backend only throws for unknown ids
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000);
  const server = createApp(Number(process.env.STORES ?? 5)).listen(port, () => console.log(`backend on http://localhost:${port}`));

  // Self-check: `SELFCHECK=1 node server.ts` hits every route once, then exits.
  if (process.env.SELFCHECK) {
    const assert: typeof import("node:assert").strict = (await import("node:assert")).strict;
    await new Promise((r) => server.once("listening", r));
    const get = async (path: string) => {
      const r = await fetch(`http://localhost:${port}${path}`);
      return { status: r.status, body: await r.json() };
    };
    assert.equal((await get("/stores")).body.length, 5);
    assert.equal((await get("/scale/20/stores")).body.length, 20);
    assert.equal((await get("/scale/21/stores")).status, 400);
    assert.equal((await get("/stores/s1/salesmen")).body.length, 8);
    assert.ok((await get("/salesmen/m1/sales?month=2026-11")).body.length >= 5);
    assert.equal((await get("/salesmen/m1/sales?month=2025-01")).status, 400);
    assert.equal((await get("/products/p1")).body.name, "Laptop");
    assert.equal((await get("/products/nope")).status, 404);
    assert.equal((await get("/scale/2/dataset")).body.stores.length, 2);
    console.log("ok — all routes answer");
    server.close();
  }
}
