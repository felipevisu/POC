// HTML report from an eval results file. Self-contained page: inline SVG charts, no external assets.
// Usage: npm run report                      (latest results/*.jsonl)
//        npm run report -- results/<file>.jsonl
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { ERROR_TYPES } from "./grade.ts";

type Row = Record<string, any>;
const MODES = [
  { id: "traditional", label: "Tool use", color: "var(--series-1)" },
  { id: "codeMode", label: "Code mode", color: "var(--series-2)" },
];
const modeLabel = (id: string) => MODES.find((m) => m.id === id)?.label ?? id;

const file = process.argv[2] ?? latest();
function latest() {
  const files = readdirSync("results").filter((f) => f.endsWith(".jsonl")).sort();
  if (!files.length) throw new Error("no results/*.jsonl yet — run `npm run eval` first");
  return `results/${files.at(-1)}`;
}
const rows: Row[] = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
if (!rows.length) throw new Error(`${file} is empty`);

// ---------- aggregation ----------
const median = (xs: number[]) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + (b ?? 0), 0);
const scales = [...new Set(rows.map((r) => r.scale))].sort((a, b) => a - b);
const tasks = [...new Set(rows.map((r) => r.task))];
const modes = MODES.filter((m) => rows.some((r) => r.mode === m.id));
const multiScale = scales.length > 1;

type Agg = { runs: number; pass: number; inTok: number | null; outTok: number | null; sec: number | null; cost: number | null; backendCalls: number | null; steps: number | null; crashes: number; errors: Record<string, number> };
function agg(rs: Row[]): Agg {
  const ok = rs.filter((r) => !r.crashed);
  const costs = ok.map((r) => r.costUsd).filter((c) => c != null);
  return {
    runs: rs.length,
    pass: rs.filter((r) => r.pass).length,
    inTok: median(ok.map((r) => r.inputTokens)),
    outTok: median(ok.map((r) => r.outputTokens)),
    sec: median(ok.map((r) => r.seconds)),
    cost: costs.length ? sum(costs) / costs.length : null,
    backendCalls: median(ok.map((r) => r.backendCalls)),
    steps: median(ok.map((r) => r.steps)),
    crashes: rs.length - ok.length,
    errors: Object.fromEntries(ERROR_TYPES.map((t) => [t, sum(ok.map((r) => r[t]))])),
  };
}
const cells = new Map<string, Agg>(); // `${scale}|${task}|${mode}`
for (const s of scales) for (const t of tasks) for (const m of modes) {
  const rs = rows.filter((r) => r.scale === s && r.task === t && r.mode === m.id);
  if (rs.length) cells.set(`${s}|${t}|${m.id}`, agg(rs));
}
const groups = scales.flatMap((s) => tasks.filter((t) => modes.some((m) => cells.has(`${s}|${t}|${m.id}`))).map((t) => ({ s, t, label: multiScale ? `${t} · ${s} stores` : t })));
const totals = Object.fromEntries(modes.map((m) => [m.id, agg(rows.filter((r) => r.mode === m.id))]));
const totalOf = (id: string, k: string) => sum(rows.filter((r) => r.mode === id && !r.crashed).map((r) => r[k] ?? 0));

// ---------- formatting ----------
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (n: number | null) => (n == null ? "–" : n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : Math.round(n).toLocaleString("en-US"));
const secs = (n: number | null) => (n == null ? "–" : `${n.toFixed(1)}s`);
const usd = (n: number | null) => (n == null ? "–" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
const ratio = (a: number, b: number) => (a && b ? `${(a / b).toFixed(1)}×` : "–");

// ---------- charts ----------
// Horizontal grouped bars: one group per task, one bar per mode. Square at the baseline, 4px round at the data end.
function barPath(x: number, y: number, w: number, h: number) {
  const r = Math.min(4, w / 2, h / 2);
  if (w <= 0) return "";
  return `M${x},${y}h${w - r}a${r},${r} 0 0 1 ${r},${r}v${h - 2 * r}a${r},${r} 0 0 1 -${r},${r}h-${w - r}z`;
}
function barChart(title: string, sub: string, pick: (a: Agg) => number | null, fmt: (n: number | null) => string) {
  // viewBox close to the card's real width so 12–13px labels render near 12–13px
  const W = 420, labelW = 100, valueW = 56, barH = 14, gap = 2, groupGap = 16, top = 4;
  const plotW = W - labelW - valueW;
  const max = Math.max(1e-9, ...groups.flatMap((g) => modes.map((m) => { const a = cells.get(`${g.s}|${g.t}|${m.id}`); return (a && pick(a)) ?? 0; })));
  const groupH = modes.length * barH + (modes.length - 1) * gap;
  const H = top + groups.length * (groupH + groupGap) - groupGap + 4;
  let svg = "";
  groups.forEach((g, gi) => {
    const y0 = top + gi * (groupH + groupGap);
    svg += `<text x="${labelW - 12}" y="${y0 + groupH / 2}" class="lbl" text-anchor="end" dominant-baseline="central">${esc(g.label)}</text>`;
    modes.forEach((m, mi) => {
      const a = cells.get(`${g.s}|${g.t}|${m.id}`);
      const v = a ? pick(a) : null;
      const y = y0 + mi * (barH + gap);
      const w = v == null ? 0 : Math.max(2, (v / max) * plotW);
      const tip = `${esc(g.label)} — ${m.label}: ${fmt(v)}`;
      svg += `<g class="hit" data-tip="${tip}"><rect x="${labelW}" y="${y - gap / 2}" width="${plotW + valueW}" height="${barH + gap}" fill="transparent"/>`;
      svg += `<path d="${barPath(labelW, y, w, barH)}" fill="${m.color}"/>`;
      svg += `<text x="${labelW + w + 6}" y="${y + barH / 2}" class="val" dominant-baseline="central">${fmt(v)}</text></g>`;
    });
  });
  svg += `<line x1="${labelW}" x2="${labelW}" y1="0" y2="${H}" class="axis"/>`;
  return chartCard(title, sub, `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${svg}</svg>`);
}

// Tokens vs store count, one small multiple per task (only when the run covered several scales).
function scaleCharts() {
  if (!multiScale) return "";
  const W = 300, H = 180, L = 48, R = 12, T = 12, B = 28;
  const charts = tasks.map((t) => {
    const pts = modes.map((m) => ({ m, p: scales.map((s) => ({ s, v: cells.get(`${s}|${t}|${m.id}`)?.inTok ?? null })).filter((p) => p.v != null) as { s: number; v: number }[] }));
    const max = Math.max(1, ...pts.flatMap((x) => x.p.map((p) => p.v)));
    const x = (s: number) => L + ((s - scales[0]) / Math.max(1, scales.at(-1)! - scales[0])) * (W - L - R);
    const y = (v: number) => T + (1 - v / max) * (H - T - B);
    let svg = [0, 0.5, 1].map((f) => `<line x1="${L}" x2="${W - R}" y1="${y(max * f)}" y2="${y(max * f)}" class="grid"/><text x="${L - 6}" y="${y(max * f)}" class="tick" text-anchor="end" dominant-baseline="central">${num(max * f)}</text>`).join("");
    svg += scales.map((s) => `<text x="${x(s)}" y="${H - 8}" class="tick" text-anchor="middle">${s}</text>`).join("");
    for (const { m, p } of pts) {
      svg += `<polyline points="${p.map((q) => `${x(q.s)},${y(q.v)}`).join(" ")}" fill="none" stroke="${m.color}" stroke-width="2" stroke-linejoin="round"/>`;
      svg += p.map((q) => `<g class="hit" data-tip="${esc(t)} · ${q.s} stores — ${m.label}: ${num(q.v)} input tokens"><circle cx="${x(q.s)}" cy="${y(q.v)}" r="12" fill="transparent"/><circle cx="${x(q.s)}" cy="${y(q.v)}" r="4" fill="${m.color}" stroke="var(--surface-1)" stroke-width="2"/></g>`).join("");
    }
    return `<figure class="mini"><figcaption>${esc(t)}</figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t)}: input tokens by store count">${svg}</svg></figure>`;
  });
  return chartCard("Input tokens as the data grows", "Median input tokens per run, by number of stores (x axis).", `<div class="minis">${charts.join("")}</div>`);
}

function chartCard(title: string, sub: string, body: string) {
  return `<section class="card"><h2>${esc(title)}</h2><p class="sub">${esc(sub)}</p>${legend()}${body}</section>`;
}
const legend = () => `<div class="legend">${modes.map((m) => `<span><i style="background:${m.color}"></i>${m.label}</span>`).join("")}</div>`;

// ---------- tables ----------
const status = (pass: number, runs: number) => {
  const cls = pass === runs ? "good" : pass === 0 ? "bad" : "warn";
  const icon = cls === "good" ? "✓" : cls === "bad" ? "✕" : "!";
  return `<span class="status ${cls}"><b aria-hidden="true">${icon}</b>${pass}/${runs}</span>`;
};
const summaryTable = () => `
<table><thead><tr><th>Task</th><th>Mode</th><th>Passed</th><th class="n">In tokens</th><th class="n">Out tokens</th><th class="n">Seconds</th><th class="n">Cost / run</th><th class="n">LLM steps</th><th class="n">Backend calls</th></tr></thead><tbody>
${groups.flatMap((g) => modes.map((m, mi) => {
  const a = cells.get(`${g.s}|${g.t}|${m.id}`);
  if (!a) return "";
  return `<tr class="${mi === 0 ? "first" : ""}"><td>${mi === 0 ? esc(g.label) : ""}</td><td><i class="dot" style="background:${m.color}"></i>${m.label}</td><td>${status(a.pass, a.runs)}</td><td class="n">${num(a.inTok)}</td><td class="n">${num(a.outTok)}</td><td class="n">${secs(a.sec)}</td><td class="n">${usd(a.cost)}</td><td class="n">${num(a.steps)}</td><td class="n">${num(a.backendCalls)}</td></tr>`;
})).join("")}
</tbody></table>`;

const ERROR_HELP: Record<string, string> = {
  format: "Reply wasn't valid JSON",
  fabricated_entity: "Named a store, salesman or product that doesn't exist",
  wrong_selection: "Picked a real but wrong entity, or the wrong rank",
  arithmetic_error: "Wrong number that appears in no tool output (miscalculated or invented)",
  misattribution: "Wrong number copied from a tool output (right data, wrong place)",
  incomplete: "Expected item missing from the reply",
};
const errorTable = () => `
<table><thead><tr><th>Error type</th>${modes.map((m) => `<th class="n"><i class="dot" style="background:${m.color}"></i>${m.label}</th>`).join("")}</tr></thead><tbody>
${ERROR_TYPES.map((t) => `<tr><td><code>${t}</code><div class="help">${ERROR_HELP[t]}</div></td>${modes.map((m) => `<td class="n">${totals[m.id].errors[t] || '<span class="muted">0</span>'}</td>`).join("")}</tr>`).join("")}
<tr><td><code>crashes</code><div class="help">Run threw before producing an answer</div></td>${modes.map((m) => `<td class="n">${totals[m.id].crashes || '<span class="muted">0</span>'}</td>`).join("")}</tr>
</tbody></table>`;

const runsTable = () => `
<table class="runs"><thead><tr><th>Task</th><th class="n">Stores</th><th class="n">Run</th><th>Mode</th><th>Result</th><th class="n">In tokens</th><th class="n">Seconds</th><th>Errors</th></tr></thead><tbody>
${rows.map((r) => {
  const errs = ERROR_TYPES.filter((t) => r[t]).map((t) => `${t} ×${r[t]}`).join(", ");
  const detail = r.crashed ? `<pre>${esc(r.crashed)}</pre>` : `<pre>${esc(r.reply)}</pre>`;
  return `<tr><td>${esc(r.task)}</td><td class="n">${r.scale}</td><td class="n">${r.run}</td><td><i class="dot" style="background:${MODES.find((m) => m.id === r.mode)?.color}"></i>${modeLabel(r.mode)}</td><td>${r.crashed ? '<span class="status bad"><b>✕</b>crash</span>' : r.pass ? '<span class="status good"><b>✓</b>pass</span>' : '<span class="status bad"><b>✕</b>fail</span>'}</td><td class="n">${num(r.inputTokens ?? null)}</td><td class="n">${secs(r.seconds ?? null)}</td><td><details><summary>${esc(errs || (r.crashed ? "crashed" : "none"))}</summary>${detail}</details></td></tr>`;
}).join("")}
</tbody></table>`;

// ---------- headline numbers ----------
const [tr, cm] = ["traditional", "codeMode"];
const both = modes.length === 2;
const tok = (id: string) => totalOf(id, "inputTokens") + totalOf(id, "outputTokens");
const kpis = modes.map((m) => {
  const a = totals[m.id];
  return `<div class="kpi"><div class="kpi-head"><i class="dot" style="background:${m.color}"></i>${m.label}</div>
    <div class="hero">${pct(a.pass, a.runs)}</div><div class="kpi-sub">passed (${a.pass} of ${a.runs} runs)</div>
    <dl><div><dt>Tokens</dt><dd>${num(tok(m.id))}</dd></div><div><dt>Time</dt><dd>${secs(totalOf(m.id, "seconds"))}</dd></div><div><dt>Cost</dt><dd>${rows.some((r) => r.mode === m.id && r.costUsd != null) ? usd(totalOf(m.id, "costUsd")) : "–"}</dd></div></dl></div>`;
}).join("");
const verdict = both
  ? `<p class="verdict">Across these runs, code mode used <strong>${ratio(tok(tr), tok(cm))} fewer tokens</strong>, finished <strong>${ratio(totalOf(tr, "seconds"), totalOf(cm, "seconds"))} faster</strong> and cost <strong>${ratio(totalOf(tr, "costUsd"), totalOf(cm, "costUsd"))} less</strong>, passing ${pct(totals[cm].pass, totals[cm].runs)} of runs against ${pct(totals[tr].pass, totals[tr].runs)} for tool use.</p>`
  : "";

const model = [...new Set(rows.map((r) => r.model))].join(", ");
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Code Mode Eval</title>
<style>
:root{color-scheme:light;--page:#f9f9f7;--surface-1:#fcfcfb;--ink:#0b0b0b;--ink-2:#52514e;--muted:#898781;--grid:#e1e0d9;--axis:#c3c2b7;--border:rgba(11,11,11,.10);
--series-1:#2a78d6;--series-2:#eb6834;--good:#006300;--good-bg:rgba(12,163,12,.12);--bad:#b42f2f;--bad-bg:rgba(208,59,59,.12);--warn:#8a5a00;--warn-bg:rgba(250,178,25,.18)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--page:#0d0d0d;--surface-1:#1a1a19;--ink:#f0efec;--ink-2:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--axis:#383835;--border:rgba(255,255,255,.10);
--series-1:#3987e5;--series-2:#d95926;--good:#0ca30c;--good-bg:rgba(12,163,12,.16);--bad:#e66767;--bad-bg:rgba(208,59,59,.18);--warn:#fab219;--warn-bg:rgba(250,178,25,.14)}}
:root[data-theme="dark"]{color-scheme:dark;--page:#0d0d0d;--surface-1:#1a1a19;--ink:#f0efec;--ink-2:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--axis:#383835;--border:rgba(255,255,255,.10);
--series-1:#3987e5;--series-2:#d95926;--good:#0ca30c;--good-bg:rgba(12,163,12,.16);--bad:#e66767;--bad-bg:rgba(208,59,59,.18);--warn:#fab219;--warn-bg:rgba(250,178,25,.14)}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1000px;margin:0 auto;padding:32px 16px 64px}
header h1{font-size:28px;line-height:1.2;margin:0 0 6px;letter-spacing:-.01em}
header p{margin:0;color:var(--ink-2)}
.meta{font-size:13px;color:var(--muted);margin-top:8px}
.verdict{font-size:17px;max-width:70ch;margin:20px 0 0}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin:24px 0}
.kpi,.card{background:var(--surface-1);border:1px solid var(--border);border-radius:12px;padding:20px}
.kpi-head{font-weight:600;color:var(--ink-2);display:flex;align-items:center}
.hero{font-size:44px;font-weight:600;line-height:1.1;margin-top:8px}
.kpi-sub{color:var(--ink-2);font-size:13px}
dl{display:flex;gap:24px;margin:16px 0 0}dl div{min-width:0}dt{font-size:12px;color:var(--muted)}dd{margin:0;font-weight:600}
.card{margin-top:16px;overflow:hidden}
h2{font-size:17px;margin:0}
.sub{margin:2px 0 12px;color:var(--ink-2);font-size:13px}
.legend{display:flex;gap:16px;font-size:13px;color:var(--ink-2);margin-bottom:12px}
.legend i,.dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px;flex:none}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr));gap:16px}
.charts .card{margin-top:0}
svg{width:100%;height:auto;display:block;overflow:visible}
svg .lbl{font-size:13px;fill:var(--ink-2)}svg .val{font-size:12px;fill:var(--ink)}svg .tick{font-size:11px;fill:var(--muted)}
svg .axis{stroke:var(--axis)}svg .grid{stroke:var(--grid)}
.minis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}
.mini{margin:0}.mini figcaption{font-size:13px;font-weight:600;color:var(--ink-2);margin-bottom:4px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:600;color:var(--ink-2);border-bottom:1px solid var(--axis);padding:8px 10px;white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid var(--grid);vertical-align:top}
tr.first td{border-top:1px solid var(--axis)}
.n{text-align:right}
td:has(.dot),th:has(.dot){white-space:nowrap}
.muted{color:var(--muted)}
.help{color:var(--muted);font-size:12px}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
.status{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:999px;font-weight:600;white-space:nowrap}
.status b{font-size:11px}
.status.good{color:var(--good);background:var(--good-bg)}.status.bad{color:var(--bad);background:var(--bad-bg)}.status.warn{color:var(--warn);background:var(--warn-bg)}
details summary{cursor:pointer;color:var(--ink-2)}
pre{white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto;background:var(--page);border:1px solid var(--border);border-radius:8px;padding:10px;font:12px/1.45 ui-monospace,Menlo,monospace;margin:8px 0 0}
#tip{position:fixed;pointer-events:none;background:var(--ink);color:var(--surface-1);font-size:12px;padding:6px 10px;border-radius:6px;opacity:0;transition:opacity .1s;max-width:280px;z-index:9}
.hit{cursor:default}
@media (max-width:600px){.hero{font-size:36px}dl{gap:16px}}
</style></head>
<body><main>
<header>
  <h1>Code mode vs tool use</h1>
  <p>The same 4 backend tools, called directly by the model (tool use) or from a script the model writes and runs in a sandbox (code mode).</p>
  <div class="meta">${esc(model)} · ${rows.length} runs · ${scales.join(", ")} stores · ${esc(file)}</div>
  ${verdict}
</header>

<div class="kpis">${kpis}</div>

<div class="charts">
${barChart("Input tokens per run", "Median. Everything the model had to read, including every tool result.", (a) => a.inTok, num)}
${barChart("Time per run", "Median wall-clock seconds.", (a) => a.sec, secs)}
${barChart("Cost per run", "Mean USD, as reported by the AI Gateway.", (a) => a.cost, usd)}
${barChart("Pass rate", "Share of runs where every field matched the known answer.", (a) => (a.pass / a.runs) * 100, (n) => (n == null ? "–" : `${Math.round(n)}%`))}
</div>
${scaleCharts()}

<section class="card"><h2>Results by task</h2><p class="sub">Medians per run. Backend calls count every real API call, including the ones code mode's script makes inside the sandbox.</p><div class="scroll">${summaryTable()}</div></section>

<section class="card"><h2>What went wrong</h2><p class="sub">Every mismatch against the known answer, by type, summed over all runs. One wrong pick can cascade into several wrong numbers after it.</p><div class="scroll">${errorTable()}</div></section>

<section class="card"><h2>Every run</h2><p class="sub">Expand a row to see the model's raw reply.</p><div class="scroll">${runsTable()}</div></section>
</main>
<div id="tip" role="tooltip"></div>
<script>
const tip = document.getElementById("tip");
document.addEventListener("pointermove", (e) => {
  const g = e.target.closest && e.target.closest("[data-tip]");
  if (!g) { tip.style.opacity = 0; return; }
  tip.textContent = g.dataset.tip;
  const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
  tip.style.left = x + "px"; tip.style.top = (e.clientY + 14) + "px"; tip.style.opacity = 1;
});
</script>
</body></html>`;

const out = file.replace(/\.jsonl$/, ".html");
writeFileSync(out, html);
console.log(`report: ${out}`);
