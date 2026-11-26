// Question bank for the chat UI. Each one says why it's interesting for traditional vs code mode,
// and carries its expected answer, computed from the backend's own data at the chosen scale.
// Graded = an eval task (strict JSON reply, checked by grade.ts). Not graded = the expected answer is shown for reference.
import { productName, revenue, salesOf, TASKS, type Data, type Month } from "./tasks.ts";

export type Question = { id: string; label: string; graded: boolean; why: string; prompt: (d: Data) => string; expected: (d: Data) => unknown };

const storeRevenue = (d: Data, storeId: string, month: Month) =>
  revenue(salesOf(d, d.salesmen.filter((m) => m.storeId === storeId).map((m) => m.id), month));
const maxBy = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, b) => (f(b) > f(a) ? b : a));

const WHY: Record<string, string> = {
  lookup:
    "The control. One tool call answers it. Traditional should win or tie here: code mode adds a step (writing a script) and a bigger prompt for no gain.",
  "store-total":
    "One store, but every salesman: 1 call for the salesmen plus 8 getSales calls, about 80 sale rows. Traditional has to carry all those rows in its context and add ~80 qty × price products in its head. Code mode loops and sums in code and only returns one number.",
  growth:
    "The heavy fan-out. Every salesman × 2 months, then the top products of the winners: about 16 calls per store (~330 at 20 stores). Traditional pays a round-trip per call and keeps every row in context, so it gets slow and its arithmetic slips. Code mode does it all in one script.",
  "top-by-category":
    "A company-wide aggregation: every sale row of every salesman, grouped by product and category. Traditional has to hold hundreds of rows in memory and rank sums it computed by hand. Code mode can group and sort in code.",
};

const free = (q: Omit<Question, "graded" | "prompt"> & { prompt: string }): Question => ({ ...q, graded: false, prompt: () => q.prompt });

export const QUESTIONS: Question[] = [
  ...TASKS.map((t) => ({ id: t.id, label: `Eval: ${t.id}`, graded: true, why: WHY[t.id] ?? "", prompt: t.prompt, expected: t.expected })),
  free({
    id: "best-store",
    label: "Best store in November",
    prompt: "Which store had the highest total revenue in 2026-11? Give the store and the amount.",
    why: "Every store's total, then a max. Traditional must sum every salesman's rows for every store before it can compare. Code mode computes all totals in one pass.",
    expected: (d) => {
      const s = maxBy(d.stores, (s) => storeRevenue(d, s.id, "2026-11"));
      return { store: s.name, revenue: storeRevenue(d, s.id, "2026-11") };
    },
  }),
  free({
    id: "best-salesman",
    label: "Best salesman overall",
    prompt: "Who sold the most in 2026-11 across all stores (revenue = qty * price), and at which store do they work?",
    why: "One getSales per salesman (8 per store), then a max, then a join back to the store. Traditional has to keep a running leaderboard in its head across many calls.",
    expected: (d) => {
      const m = maxBy(d.salesmen, (m) => revenue(salesOf(d, [m.id], "2026-11")));
      return { salesman: m.name, store: d.stores.find((s) => s.id === m.storeId)!.name, revenue: revenue(salesOf(d, [m.id], "2026-11")) };
    },
  }),
  free({
    id: "team-sizes",
    label: "Stores and team sizes",
    prompt: "List every store and how many salesmen it has.",
    why: "Cheap fan-out with no arithmetic: one listSalesmen per store. Shows the cost of round-trips alone, without math errors mixed in.",
    expected: (d) => Object.fromEntries(d.stores.map((s) => [s.name, d.salesmen.filter((m) => m.storeId === s.id).length])),
  }),
  free({
    id: "company-trend",
    label: "Company Oct vs Nov",
    prompt: "Compare the total company revenue of 2026-10 vs 2026-11. Did it grow or shrink, and by how much?",
    why: "Every sale row of both months summed into 2 numbers. Huge input, tiny output: the case where code mode keeps the context smallest.",
    expected: (d) => {
      const ids = d.salesmen.map((m) => m.id);
      const oct = revenue(salesOf(d, ids, "2026-10")), nov = revenue(salesOf(d, ids, "2026-11"));
      return { "2026-10": oct, "2026-11": nov, change: nov - oct };
    },
  }),
  free({
    id: "units-by-category",
    label: "Units by category",
    prompt: "Which product category sold the most units (sum of qty) across all stores in 2026-11?",
    why: "Needs a product lookup to learn each row's category (getProduct), then grouping. Traditional has to remember which id is which category while it counts.",
    expected: (d) => {
      const units: Record<string, number> = {};
      for (const s of salesOf(d, d.salesmen.map((m) => m.id), "2026-11")) {
        const c = d.products.find((p) => p.id === s.productId)!.category;
        units[c] = (units[c] ?? 0) + s.qty;
      }
      return { winner: maxBy(Object.keys(units), (c) => units[c]), units };
    },
  }),
  free({
    id: "one-salesman",
    label: "One salesman's month",
    prompt: "Show salesman m1's 2026-10 sales with product names, and their total revenue for the month.",
    why: "Small and mostly a lookup: 1 getSales plus a getProduct per distinct product. Both modes should get it right; compare how many steps each one takes.",
    expected: (d) => {
      const rows = salesOf(d, ["m1"], "2026-10");
      return { sales: rows.map((s) => ({ product: productName(d, s.productId), qty: s.qty, price: s.price, revenue: s.qty * s.price })), total: revenue(rows) };
    },
  }),
  free({
    id: "worst-store",
    label: "Weakest store growth",
    prompt: "Which store's revenue dropped the most (or grew the least) from 2026-10 to 2026-11?",
    why: "Two months for every store, then a min. Like growth, but at the store level and with only one number to report, so mistakes are easy to spot.",
    expected: (d) => {
      const g = (id: string) => storeRevenue(d, id, "2026-11") - storeRevenue(d, id, "2026-10");
      const s = maxBy(d.stores, (s) => -g(s.id));
      return { store: s.name, change: g(s.id) };
    },
  }),
];
