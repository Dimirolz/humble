// The dashboard SPA: views, filters, rendering. Where the numbers come from is the backend
// (dashboard/backend.ts): the server (remote.ts, the Cloudflare default: the site's Durable Object
// computes, this page renders and caches results by etag), or this browser (local.ts: the Wasm core over
// the chunk cache, `--compute browser`). Entry points: main.ts, main-browser.ts.
import { type Query } from "../src/core/engine.ts";
import type { Backend } from "./backend.ts";

const $ = (id: string) => document.getElementById(id)!;
type Filter = { dim: string; op: string; values: string[] };
const state: { site: string; days: number; tz: string; filters: Filter[]; testMode: boolean } = {
  site: "", days: 7, tz: "UTC", filters: [], testMode: false,
};
export let token = new URLSearchParams(location.hash.slice(1)).get("token") ?? localStorage.getItem("humble-token") ?? "";
if (location.hash.includes("token=")) { localStorage.setItem("humble-token", token); history.replaceState(null, "", location.pathname + location.search); }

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

let be: Backend & { server?: boolean };
let newest = 0; // test mode: the newest event (realtime's "now")

/** "syncing…" overlay while a browser-compute view downloads more than 1 MB or 10 ranges */
export function watchSync(s: { progress: { done: number; total: number; requests: number }; onProgress: ((p: { done: number; total: number; requests: number }) => void) | null } | null) {
  if (!s) return void ($("sync").hidden = true);
  s.progress = { done: 0, total: 0, requests: 0 };
  s.onProgress = (p) => {
    const big = p.total > 1 << 20 || p.requests > 10;
    $("sync").hidden = !big || p.done >= p.total;
    if (big) $("sync").textContent = `syncing… ${(p.done / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB`;
  };
}

/** draws the view from this browser's cache while the request runs (remote mode) */
async function drawCached(qs: Query[]) {
  const c = await be.peek?.(qs).catch(() => null);
  if (c) render(c, "cached; updating…");
}

async function refresh() {
  const qs = queries();
  await drawCached(qs);
  try {
    const r = await be.view(qs, {});
    render(r.results, r.how);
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
    be.setToken(token);
    $("login").hidden = true;
    start();
  };
}

type Config = { sites: string[]; tz: string; testMode: boolean; publicDashboard?: boolean };
/** remote mode: the config is kept for a day, so a warm reload is one request (the view) */
function cachedConfig(): Config | null {
  try {
    const x = JSON.parse(localStorage.getItem("humble-config") ?? "null") as { c: Config; t: number } | null;
    return x && Date.now() - x.t < 86_400_000 ? x.c : null;
  } catch {
    return null;
  }
}

async function start() {
  let c: Config;
  const cc = be.mode === "remote" ? cachedConfig() : null;
  if (cc && (cc.publicDashboard || token)) c = cc;
  else {
    try {
      c = (await api("/api/config")).json; // a public dashboard answers without a token
      localStorage.setItem("humble-config", JSON.stringify({ c, t: Date.now() }));
    } catch {
      return showLogin();
    }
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
  if (be.mode === "remote") return realtime(true); // one request: the view and realtime
  await refresh();
  realtime();
}

let rtTimer = 0;
/**
 * Every 30 s, and once at start: the realtime numbers. Remote: one request carries the view's queries
 * (with the etags this browser holds) and the realtime ones; the view is redrawn if a result changed.
 * Browser: a diff sync, realtime computed here, the view recomputed if data changed.
 */
async function realtime(first = false) {
  clearTimeout(rtTimer);
  try {
    const qs = queries();
    if (first) await drawCached(qs);
    const r = await be.view(qs, { rt: true, now: state.testMode ? newest : undefined, quiet: be.mode === "browser" });
    const t = r.rt!.totals, pages = r.rt!.pages as any[];
    $("rt").innerHTML = `<span class="dot"></span><b>${t.visitors}</b> ${t.visitors === 1 ? "visitor" : "visitors"} in the last 5 min` +
      (pages.length ? ` <span class="muted">· ${pages.slice(0, 3).map((p: any) => esc(p.key)).join(", ")}</span>` : "");
    if (be.mode === "remote" && (first || r.changed)) render(r.results, r.how);
    else if (be.mode === "browser" && r.changed && rtTimer) refresh();
  } catch (e: any) {
    if (first) {
      if (String(e.message).includes("unauthorized")) {
        localStorage.removeItem("humble-config");
        return showLogin();
      }
      $("status").textContent = "error: " + e.message;
    }
    $("rt").textContent = "";
  }
  rtTimer = setTimeout(realtime, 30_000) as unknown as number;
}

async function pickAnchor() {
  const a = await be.anchor(state.site);
  dataEnd = a.lastDay !== null ? new Date(a.lastDay * 86_400_000) : null;
  newest = a.newest;
}

$("logout").onclick = () => { localStorage.removeItem("humble-token"); localStorage.removeItem("humble-config"); token = ""; location.reload(); };
$("range").onchange = (e) => { state.days = +(e.target as HTMLSelectElement).value; refresh(); };
$("site").onchange = async (e) => { state.site = (e.target as HTMLSelectElement).value; state.filters = []; renderFilters(); if (state.testMode) await pickAnchor(); if (be.mode === "remote") return realtime(true); refresh(); realtime(); };
$("server").onchange = (e) => { be.server = (e.target as HTMLInputElement).checked; refresh(); };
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

export function run(b: Backend & { server?: boolean }) {
  be = b;
  ($("server").parentElement as HTMLElement).hidden = b.mode !== "browser";
  (window as any).humbleTest = { browserQueries: (qs: Query[], o: any) => be.test(qs, o), token: (t: string) => { token = t; be.setToken(t); } };
  start();
}
