// The dashboard SPA. Every view runs here, in the same Wasm core as the Worker, over the normalized
// cache (store.ts): one bundle request syncs the manifest diff and log tail, then only missing column
// chunks are fetched (HTTP Range on immutable objects). "Compute on the Worker" sends the same queries
// to POST /api/query instead (comparison; what agents use).
import { Core } from "../src/core/wasm.ts";
import { type Query } from "../src/core/engine.ts";
import { Store } from "./store.ts";

const $ = (id: string) => document.getElementById(id)!;
const DAY = 86_400_000_000;
type Filter = { dim: string; op: string; values: string[] };
const state: { site: string; days: number; tz: string; filters: Filter[]; server: boolean; testMode: boolean } = {
  site: "", days: 7, tz: "UTC", filters: [], server: false, testMode: false,
};
let token = new URLSearchParams(location.hash.slice(1)).get("token") ?? localStorage.getItem("humble-token") ?? "";
if (location.hash.includes("token=")) { localStorage.setItem("humble-token", token); history.replaceState(null, "", location.pathname + location.search); }
let corePromise: Promise<Core> | null = null;
const loadCore = () => (corePromise ??= WebAssembly.compileStreaming(fetch("hbcore.wasm")).then((m) => Core.load(m)));

const LISTS: [string, string][] = [
  ["path", "Pages"], ["entry_page", "Entry pages"], ["exit_page", "Exit pages"], ["ref_host", "Referrers"],
  ["country", "Countries"], ["browser", "Browsers"], ["os", "Operating systems"], ["device", "Devices"],
  ["utm_source", "UTM sources"], ["event_name", "Events"],
];

async function api(path: string, body?: unknown): Promise<{ json: any; meter: string | null }> {
  const r = await fetch(path.replace(/^\//, ""), { method: body ? "POST" : "GET", headers: token ? { authorization: "Bearer " + token } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) throw new Error("unauthorized");
  if (!r.ok) throw new Error(await r.text());
  return { json: await r.json(), meter: r.headers.get("x-meter") };
}

/** local midnight in tz, as UTC µs: the instant whose wall clock in tz is y-m-d 00:00 */
function localMidnight(y: number, m: number, d: number, tz: string): number {
  let t = Date.UTC(y, m, d);
  for (let i = 0; i < 3; i++) {
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(t);
    const g = (k: string) => +p.find((x) => x.type === k)!.value;
    const wall = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
    t += Date.UTC(y, m, d) - wall;
  }
  return t * 1000;
}

/** the calendar day of instant t in tz, as a UTC-midnight Date */
function dayIn(t: Date, tz: string): Date {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(t);
  const g = (k: string) => +p.find((x) => x.type === k)!.value;
  return new Date(Date.UTC(g("year"), g("month") - 1, g("day")));
}

function rangeFor(endDay: Date, days: number, tz: string): [number, number] {
  const y = endDay.getUTCFullYear(), m = endDay.getUTCMonth(), d = endDay.getUTCDate();
  return [localMidnight(y, m, d - days + 1, tz), localMidnight(y, m, d + 1, tz)];
}

let bucketKeys: string[] = []; // every bucket of the range, so empty hours/days show as zero
let dataEnd: Date | null = null; // anchor: today, or the newest day with data if today has none

function queries(): Query[] {
  const today = new Date(Date.now() + 0);
  const end = state.testMode && dataEnd && dataEnd < today ? dataEnd : today; // test data may be in the past
  const [from, to] = rangeFor(dayIn(end, state.tz), state.days, state.tz);
  const base = { site: state.site, from, to, tz: state.tz, filters: state.filters };
  const endDay = dayIn(end, state.tz);
  bucketKeys = [];
  for (let i = 0; i < (state.days === 1 ? 24 : state.days); i++) {
    const d = new Date(endDay.getTime() - (state.days === 1 ? 0 : (state.days - 1 - i) * 86_400_000));
    bucketKeys.push(d.toISOString().slice(0, 10) + "T" + (state.days === 1 ? String(i).padStart(2, "0") : "00") + ":00");
  }
  return [
    { ...base, id: "totals" },
    { ...base, id: "series", group_by: state.days === 1 ? "time:hour" : "time:day" },
    ...LISTS.map(([g]) => ({ ...base, id: g, group_by: g, limit: 10, order_by: g === "event_name" ? "events" : "visitors" })),
  ];
}

const fmtN = (n: number) => (n >= 10_000 ? (n / 1000).toFixed(n >= 100_000 ? 0 : 1) + "k" : String(n));

function render(results: any[], how: string) {
  const by = Object.fromEntries(results.map((r) => [r.id, r.rows]));
  const t = by.totals[0];
  const dur = t.sessions ? Math.round(t.duration_us / t.sessions / 1e6) : 0;
  $("tiles").innerHTML = [
    ["Visitors", fmtN(t.visitors)], ["Pageviews", fmtN(t.pageviews)], ["Sessions", fmtN(t.sessions)],
    ["Bounce rate", t.sessions ? Math.round((100 * t.bounces) / t.sessions) + "%" : "-"],
    ["Visit duration", `${Math.floor(dur / 60)}m ${dur % 60}s`], ["Events", fmtN(t.events)],
  ].map(([l, v]) => `<div class="tile"><div class="v">${v}</div><div class="l">${l}</div></div>`).join("");
  const got = new Map((by.series as any[]).map((r) => [r.key, r]));
  renderChart(bucketKeys.map((k) => got.get(k) ?? { key: k, visitors: 0, pageviews: 0 }));
  $("lists").innerHTML = LISTS.map(([g, title]) => {
    const rows = (by[g] as any[]).filter((r) => g !== "event_name" || r.key !== "");
    const metric = g === "event_name" ? "events" : "visitors";
    const max = Math.max(1, ...rows.map((r) => r[metric]));
    return `<div class="list"><h3>${title}</h3><table>${rows.map((r) => `<tr><td class="k" data-dim="${g}" data-v="${esc(r.key)}"><div class="bar" style="width:${(100 * r[metric]) / max}%"></div><span>${esc(r.key || "(none)")}</span></td><td class="n">${fmtN(r[metric])}</td></tr>`).join("") || `<tr><td class="n">no data</td></tr>`}</table></div>`;
  }).join("");
  $("status").textContent = how;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function renderChart(rows: any[]) {
  const W = 1000, H = 160, pad = 18;
  const max = Math.max(1, ...rows.map((r) => r.visitors));
  const n = Math.max(rows.length, 1);
  const bw = Math.min(24, (W / n) * 0.7);
  const bars = rows.map((r, i) => {
    const h = ((H - pad) * r.visitors) / max;
    if (r.visitors === 0) return `<rect x="${(W / n) * i}" y="0" width="${W / n}" height="${H}" fill="transparent" data-i="${i}"></rect>`;
    const x = (W / n) * (i + 0.5) - bw / 2;
    return `<path d="M${x},${H - pad} v${-Math.max(h - 4, 0)} q0,-4 4,-4 h${bw - 8} q4,0 4,4 v${Math.max(h - 4, 0)} z" fill="var(--series-1)" data-i="${i}"></path><rect x="${(W / n) * i}" y="0" width="${W / n}" height="${H}" fill="transparent" data-i="${i}"></rect>`;
  }).join("");
  const lbl = rows.length ? `<text x="0" y="${H - 2}" font-size="11" fill="var(--text-muted)">${rows[0].key.slice(0, 10)}</text><text x="${W}" y="${H - 2}" font-size="11" text-anchor="end" fill="var(--text-muted)">${rows[rows.length - 1].key.slice(0, 10)}</text>` : "";
  $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="visitors over time"><line x1="0" x2="${W}" y1="${H - pad}" y2="${H - pad}" stroke="var(--border)"></line>${bars}${lbl}</svg><div class="tip" hidden></div>`;
  const tip = $("chart").querySelector(".tip") as HTMLElement;
  $("chart").querySelector("svg")!.addEventListener("pointermove", (e) => {
    const i = (e.target as Element).getAttribute("data-i");
    if (i === null) return (tip.hidden = true) as any;
    const r = rows[+i];
    tip.hidden = false;
    tip.textContent = `${r.key.replace("T", " ")}: ${r.visitors} visitors, ${r.pageviews} pageviews`;
    const box = $("chart").getBoundingClientRect();
    tip.style.left = Math.min(e.clientX - box.left + 8, box.width - 220) + "px";
    tip.style.top = "0px";
  });
  $("chart").querySelector("svg")!.addEventListener("pointerleave", () => (tip.hidden = true));
}

let store = new Store(".", token);

/** "syncing…" overlay while a view downloads more than 1 MB or 10 ranges (first open, a long range) */
function watchSync(s: Store) {
  s.progress = { done: 0, total: 0, requests: 0 };
  s.onProgress = (p) => {
    const big = p.total > 1 << 20 || p.requests > 10;
    $("sync").hidden = !big || p.done >= p.total;
    if (big) $("sync").textContent = `syncing… ${(p.done / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB`;
  };
}

/** the browser path; also the test hook for the differential (window.humbleTest) */
async function browserQueries(qs: Query[], opts: { useRollups?: boolean; cache?: boolean; cold?: boolean; results?: boolean; batch?: boolean } = {}) {
  const core = await loadCore();
  const s = opts.cache === false ? new Store(".", token, { persist: false, core }) : store;
  if (opts.batch !== undefined) s.setBatch(opts.batch);
  if (opts.cold) await s.reset();
  const m0 = { ...s.meter };
  const out: any[] = [];
  const t0 = performance.now();
  const bySite = new Map<string, Query[]>();
  for (const q of qs) (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(q);
  const stats: any[] = [];
  for (const [site, group] of bySite) {
    await s.sync(site, Math.floor(Math.min(...group.map((q) => q.from)) / DAY));
    const r = await s.query(core, group, { useRollups: opts.useRollups ?? true, results: opts.results });
    out.push(...r.results);
    stats.push(r.stats);
  }
  const meter = Object.fromEntries(Object.entries(s.meter).map(([k, v]) => [k, v - (m0 as any)[k]]));
  return { results: qs.map((q) => out.find((r) => r.id === q.id)), meter, ms: performance.now() - t0, stats };
}
(window as any).humbleTest = { browserQueries, token: (t: string) => { token = t; store = new Store(".", token); } };

async function refresh() {
  const qs = queries();
  const t0 = performance.now();
  try {
    if (state.server) {
      const r = await api("/api/query", { queries: qs });
      render(r.json.results, `computed by the Worker: ${Math.round(performance.now() - t0)} ms`);
    } else {
      watchSync(store);
      const r = await browserQueries(qs);
      $("sync").hidden = true;
      const kb = (n: number) => (n / 1024).toFixed(0) + " KiB";
      render(r.results, `computed in this browser: ${kb(r.meter.bytes)} downloaded in ${r.meter.requests} requests, ${kb(r.meter.idbBytes)} from IndexedDB, ${kb(r.meter.memBytes)} from memory, ${r.meter.resultHits}/${qs.length} cached results, ${Math.round(r.ms)} ms`);
    }
  } catch (e: any) {
    $("sync").hidden = true;
    if (String(e.message).includes("unauthorized") || String(e.message).includes(" 401")) return showLogin();
    $("status").textContent = "error: " + e.message;
  }
}

function renderFilters() {
  $("filters").innerHTML = state.filters.map((f, i) => `<span class="chip" data-i="${i}">${f.dim} = ${esc(f.values[0] || "(none)")} ✕</span>`).join("");
}

function showLogin() {
  $("login").hidden = false;
  $("go").onclick = () => {
    token = ($("token") as HTMLInputElement).value.trim();
    localStorage.setItem("humble-token", token);
    store = new Store(".", token);
    $("login").hidden = true;
    start();
  };
}

async function start() {
  let c: { sites: string[]; tz: string; testMode: boolean; publicDashboard?: boolean };
  try {
    c = (await api("/api/config")).json; // a public dashboard answers without a token
  } catch {
    return showLogin();
  }
  $("logout").hidden = !!c.publicDashboard;
  state.tz = c.tz;
  state.testMode = c.testMode;
  $("tz").textContent = c.tz;
  const sel = $("site") as HTMLSelectElement;
  sel.innerHTML = c.sites.map((s) => `<option>${esc(s)}</option>`).join("");
  state.site = new URLSearchParams(location.search).get("site") ?? c.sites[0] ?? "";
  sel.value = state.site;
  sel.hidden = c.sites.length < 2;
  if (state.testMode) await pickAnchor();
  rtTimer = 0;
  await refresh();
  realtime();
}

let rtTimer = 0;
/** every 30 s: a diff sync (usually just the tail), realtime computed here, the view redrawn if data changed */
async function realtime() {
  clearTimeout(rtTimer);
  try {
    const core = await loadCore();
    const changed = await store.sync(state.site, Math.floor(queries()[0].from / DAY));
    // test data lives in the past: "now" is its newest event there
    const now = state.testMode ? newestEvent() : Date.now() * 1000;
    const base = { site: state.site, from: now - 300_000_000, to: now + 60_000_000, tz: "UTC" };
    const r = await store.query(core, [{ ...base, id: "totals" }, { ...base, id: "pages", group_by: "path", limit: 5 }], { window: true });
    const t = r.results[0].rows[0], pages = r.results[1].rows as any[];
    $("rt").innerHTML = `<span class="dot"></span><b>${t.visitors}</b> ${t.visitors === 1 ? "visitor" : "visitors"} in the last 5 min` +
      (pages.length ? ` <span class="muted">· ${pages.slice(0, 3).map((p: any) => esc(p.key)).join(", ")}</span>` : "");
    if (changed && rtTimer) refresh();
  } catch {
    $("rt").textContent = "";
  }
  rtTimer = setTimeout(realtime, 30_000) as unknown as number;
}

function newestEvent(): number {
  let t = 0;
  for (const r of store.rowsOf(state.site)) for (const g of r.segs) t = Math.max(t, g.tmax);
  return t;
}

async function pickAnchor() {
  await store.sync(state.site, -1e6);
  const days = store.rowsOf(state.site).map((r) => r.day);
  dataEnd = days.length ? new Date(Math.max(...days) * 86_400_000) : null;
}

$("logout").onclick = () => { localStorage.removeItem("humble-token"); token = ""; location.reload(); };
$("range").onchange = (e) => { state.days = +(e.target as HTMLSelectElement).value; refresh(); };
$("site").onchange = async (e) => { state.site = (e.target as HTMLSelectElement).value; state.filters = []; renderFilters(); if (state.testMode) await pickAnchor(); refresh(); realtime(); };
$("server").onchange = (e) => { state.server = (e.target as HTMLInputElement).checked; refresh(); };
$("lists").onclick = (e) => {
  const td = (e.target as Element).closest("td.k") as HTMLElement | null;
  if (!td) return;
  state.filters.push({ dim: td.dataset.dim!, op: "eq", values: [td.dataset.v ?? ""] });
  renderFilters();
  refresh();
};
$("filters").onclick = (e) => {
  const c = (e.target as Element).closest(".chip") as HTMLElement | null;
  if (!c) return;
  state.filters.splice(+c.dataset.i!, 1);
  renderFilters();
  refresh();
};
start();
