// The dashboard SPA. Default view: one POST /api/query, answered by the Worker from rollups.
// Filtered views (or "compute in browser"): the same queries run here, in the same Wasm core, over
// column blobs fetched from the Worker and cached in the browser.
import { Core } from "../src/core/wasm.ts";
import { runQueries, type Query } from "../src/core/engine.ts";
import { HttpSource } from "./source.ts";

const $ = (id: string) => document.getElementById(id)!;
const DAY = 86_400_000_000;
type Filter = { dim: string; op: string; values: string[] };
const state: { site: string; days: number; tz: string; filters: Filter[]; browser: boolean; testMode: boolean } = {
  site: "", days: 7, tz: "UTC", filters: [], browser: false, testMode: false,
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

const src = () => new HttpSource(".", token);

/** the browser path; also the test hook for the differential (window.humbleTest) */
async function browserQueries(qs: Query[], opts: { useRollups?: boolean; eventual?: boolean; cache?: boolean } = {}) {
  const core = await loadCore();
  const s = new HttpSource(".", token, opts.cache ?? true);
  const out: any[] = [];
  const t0 = performance.now();
  const bySite = new Map<string, Query[]>();
  for (const q of qs) (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(q);
  const stats: any[] = [];
  for (const [site, group] of bySite) {
    await s.load(site, opts.eventual);
    const r = await runQueries(core, s, group, { useRollups: opts.useRollups ?? true });
    out.push(...r.results);
    stats.push(r.stats);
  }
  return { results: qs.map((q) => out.find((r) => r.id === q.id)), meter: s.meter, ms: performance.now() - t0, stats };
}
(window as any).humbleTest = { browserQueries, token: (t: string) => (token = t) };

async function refresh() {
  const qs = queries();
  const t0 = performance.now();
  try {
    if (state.filters.length || state.browser) {
      const r = await browserQueries(qs);
      render(r.results, `computed in this browser (Wasm core): ${(r.meter.bytes / 1024).toFixed(0)} KiB downloaded, ${(r.meter.cached / 1024).toFixed(0)} KiB from cache, ${r.meter.requests} requests, ${Math.round(r.ms)} ms`);
    } else {
      const r = await api("/api/query", { queries: qs });
      render(r.json.results, `computed by the Worker from rollups: ${Math.round(performance.now() - t0)} ms`);
    }
  } catch (e: any) {
    if (String(e.message).includes("unauthorized")) return showLogin();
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
  refresh();
  realtime();
}

let rtTimer = 0;
async function realtime() {
  clearTimeout(rtTimer);
  try {
    const r = (await api(`/api/realtime?site=${encodeURIComponent(state.site)}`)).json;
    $("rt").innerHTML = `<span class="dot"></span><b>${r.totals.visitors}</b> ${r.totals.visitors === 1 ? "visitor" : "visitors"} in the last 5 min` +
      (r.pages.length ? ` <span class="muted">· ${r.pages.slice(0, 3).map((p: any) => esc(p.key)).join(", ")}</span>` : "");
  } catch {
    $("rt").textContent = "";
  }
  rtTimer = setTimeout(realtime, 30_000) as unknown as number;
}

async function pickAnchor() {
  const s = src();
  await s.load(state.site, true);
  const days = Object.keys((await s.manifest()).sites[state.site]?.days ?? {}).map(Number);
  dataEnd = days.length ? new Date(Math.max(...days) * 86_400_000) : null;
}

$("logout").onclick = () => { localStorage.removeItem("humble-token"); token = ""; location.reload(); };
$("range").onchange = (e) => { state.days = +(e.target as HTMLSelectElement).value; refresh(); };
$("site").onchange = async (e) => { state.site = (e.target as HTMLSelectElement).value; state.filters = []; renderFilters(); if (state.testMode) await pickAnchor(); refresh(); realtime(); };
$("browser").onchange = (e) => { state.browser = (e.target as HTMLInputElement).checked; refresh(); };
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
void DAY;
start();
