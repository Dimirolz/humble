// The agent door (v0.5): a minimal MCP server (streamable HTTP, JSON answers, stateless) over
// the same v1 plans the dashboard uses. Platform-neutral: a host supplies an AgentBackend (the Cloudflare one
// forwards to the site's Durable Object; a Node/Rust host would run the plans in-process) and an auth check.
//
// Rules for answers (docs/INSTALL-CONTRACT.md "Agents"):
//   - small, named JSON: no positional arrays, top lists capped (default 10), derived rates computed here;
//   - every answer names the site, the time zone and the resolved local dates (no "7d" left for the agent to guess);
//   - overview always carries the comparison period and the change;
//   - errors are {code, message, hint, valid_values?}: a tool error (isError) for bad arguments, JSON-RPC
//     errors only for protocol faults;
//   - initialize, tools/list and ping need no data and no token check against storage.
import { DIMS, addDays, localDate, localMidnight, ranges, type Dim, type Filter, type ListPage, type Overview, type Period, type Realtime, type Totals, type V1Query } from "./v1.ts";
import type { Query } from "./engine.ts";
import { offsetMs } from "./tz.ts";

export const MCP_VERSION = "0.5.0";
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** v1 periods (the dash track may add more; keep in step with src/core/v1.ts readQuery) */
export const PERIODS: Period[] = ["today", "7d", "30d"];
/** dimensions an agent may name, with friendlier aliases */
const ALIAS: Record<string, Dim> = { page: "path", pages: "path", referrer: "ref_host", referrers: "ref_host", source: "ref_host", sources: "ref_host",
  utm: "utm_source", countries: "country", browsers: "browser", devices: "device", event: "event_name", events: "event_name", entry: "entry_page", exit: "exit_page" };
const SMALL = 50;

export interface AgentBackend {
  sites: string[];
  tz: string;
  nowUs(): number;
  /** the dashboard URL of a site (no key in it) */
  dashboard(site: string): string;
  overview(site: string, q: V1Query, nowUs: number): Promise<Overview>;
  list(site: string, q: V1Query, dim: Dim, limit: number, search: string, nowUs: number): Promise<ListPage>;
  realtime(site: string, nowUs: number): Promise<Realtime>;
  /** raw core queries (export_day) answered in one storage request */
  query(site: string, qs: Query[]): Promise<any[][]>;
}

export class ToolError extends Error {
  constructor(public code: string, message: string, public hint: string, public valid_values?: string[]) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint, ...(this.valid_values ? { valid_values: this.valid_values } : {}) };
  }
}

// ------------------------------------------------------------------------------------------- tools

const siteProp = { type: "string", description: "Site hostname, e.g. \"blog.example.com\". Optional when the install has one site (see the sites tool)." };
const periodProp = { type: "string", enum: PERIODS, default: "7d", description: "today = local midnight to now (hourly); 7d / 30d = the last N local days including today (daily)." };
const filtersProp = { type: "object", additionalProperties: { type: "string" }, description: `Exact-match filters, ANDed, one value per dimension, e.g. {"path": "/posts/x/", "country": "DE"}. "" means none/direct. Dimensions: ${DIMS.join(", ")}.` };

export const TOOLS = [
  { name: "sites", title: "Sites", description: "The sites this install counts, with their time zone, today's local date and dashboard URL. Call first if you do not know the hostname.",
    inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "overview", title: "Overview with comparison", description: "Totals (visitors, pageviews, sessions, bounce rate, average visit, events) for a period AND the previous period of the same length, the change, a per-day (per-hour for today) series and the top 5 pages, referrers and countries. Compare before concluding: the previous period is always included.",
    inputSchema: { type: "object", properties: { site: siteProp, period: periodProp, filters: filtersProp } }, annotations: { readOnlyHint: true } },
  { name: "list", title: "Top list", description: "One ranked list (by visitors; events by count) for a period, with each row's share. Use for 'top pages', 'where do visitors come from', 'which countries'.",
    inputSchema: { type: "object", required: ["dim"], properties: { site: siteProp, dim: { type: "string", enum: [...DIMS], description: "path, entry_page, exit_page, ref_host (referrer host), utm_source, country (ISO code), browser, os, device, event_name" },
      period: periodProp, filters: filtersProp, limit: { type: "integer", minimum: 1, maximum: 100, default: 10 }, search: { type: "string", description: "case-insensitive substring of the key" } } }, annotations: { readOnlyHint: true } },
  { name: "realtime", title: "Reading now", description: "Visitors in the last 5 minutes and the pages they read.",
    inputSchema: { type: "object", properties: { site: siteProp } }, annotations: { readOnlyHint: true } },
  { name: "export_day", title: "Export one day", description: "Everything about one local day as format humble-day/1: totals, 24 hourly buckets, and every list (path, entry/exit page, referrer, UTM source, country, browser, OS, device, event) up to `limit` rows each. For archiving or your own analysis.",
    inputSchema: { type: "object", properties: { site: siteProp, date: { type: "string", description: "local date YYYY-MM-DD in the site's time zone; default: yesterday" },
      limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 } } }, annotations: { readOnlyHint: true } },
];

const INSTRUCTIONS = "humble: cookieless web analytics for this install's sites (read-only). Start with `sites` if unsure of the hostname, then `overview` " +
  "(it always includes the previous period). Rules: compare before concluding; with under ~50 visitors a percentage change is noise, say so; " +
  "known bots are already excluded, visitors are counted per day (a person on two days counts twice in a 7-day total); all dates are local to the site's tz.";

// ----------------------------------------------------------------------------------------- arguments

type Args = Record<string, unknown>;

function siteArg(a: Args, b: AgentBackend): string {
  const s = a.site;
  if (s === undefined || s === null || s === "") {
    if (b.sites.length === 1) return b.sites[0];
    throw new ToolError("site_required", "This install counts several sites; name one.", "Pass site, e.g. {\"site\": \"" + b.sites[0] + "\"}.", b.sites);
  }
  if (typeof s !== "string") throw new ToolError("bad_argument", "site must be a string (a hostname).", "Pass a hostname from valid_values.", b.sites);
  const host = s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!b.sites.includes(host)) throw new ToolError("unknown_site", `${JSON.stringify(s)} is not counted by this install.`, "Use one of valid_values (the sites tool lists them).", b.sites);
  return host;
}

function periodArg(a: Args): Period {
  const p = a.period ?? "7d";
  if (typeof p !== "string" || !(PERIODS as string[]).includes(p)) {
    const near: Record<string, string> = { week: "7d", "7 days": "7d", last_7_days: "7d", month: "30d", "30 days": "30d", last_30_days: "30d", day: "today" };
    throw new ToolError("bad_argument", `period ${JSON.stringify(p)} is not supported.`, near[String(p).toLowerCase()] ? `Did you mean "${near[String(p).toLowerCase()]}"?` : "Use one of valid_values.", PERIODS);
  }
  return p as Period;
}

function dimArg(v: unknown, what = "dim"): Dim {
  const d = typeof v === "string" ? (ALIAS[v.toLowerCase()] ?? v.toLowerCase()) : v;
  if (typeof d !== "string" || !(DIMS as readonly string[]).includes(d)) throw new ToolError("bad_argument", `${what} ${JSON.stringify(v)} is not a dimension.`, "Use one of valid_values.", [...DIMS]);
  return d as Dim;
}

function filtersArg(a: Args): Filter[] {
  const f = a.filters;
  if (f === undefined || f === null) return [];
  const pairs: [unknown, unknown][] = Array.isArray(f) ? f.map((x: any) => [x?.dim, x?.value]) : typeof f === "object" ? Object.entries(f as object) : [];
  if (!Array.isArray(f) && typeof f !== "object") throw new ToolError("bad_argument", "filters must be an object {dimension: value}.", "Example: {\"path\": \"/about/\"}.");
  const seen = new Set<string>();
  return pairs.map(([k, v]) => {
    const dim = dimArg(k, "filter dimension");
    if (typeof v !== "string") throw new ToolError("bad_argument", `filter ${dim}: the value must be a string.`, "\"\" means none / direct.");
    if (seen.has(dim)) throw new ToolError("bad_argument", `filter ${dim} given twice.`, "One value per dimension.");
    seen.add(dim);
    return { dim, value: v };
  });
}

function intArg(v: unknown, def: number, min: number, max: number, name: string): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ToolError("bad_argument", `${name} must be an integer ${min}-${max}.`, `Default ${def}.`);
  return v;
}

// ------------------------------------------------------------------------------------------- shapes

const pad = (n: number) => String(n).padStart(2, "0");
/** local ISO time with offset, minute precision: 2026-11-13T14:05+04:00 */
export function localIso(us: number, tz: string): string {
  const ms = Math.floor(us / 1000), off = offsetMs(tz, ms), d = new Date(ms + off), a = Math.abs(off) / 60000;
  return `${d.toISOString().slice(0, 16)}${off < 0 ? "-" : "+"}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const round = (x: number, k = 1) => Math.round(x * 10 ** k) / 10 ** k;
function nice(t: Totals) {
  return { visitors: t.visitors, pageviews: t.pageviews, sessions: t.sessions, bounce_rate_pct: t.sessions ? round((100 * t.bounces) / t.sessions) : null,
    avg_visit_s: t.sessions ? Math.round(t.duration_us / t.sessions / 1e6) : null, events: t.events };
}
function change(cur: number, prev: number) {
  return { now: cur, before: prev, diff: cur - prev, pct: prev ? round((100 * (cur - prev)) / prev) : null };
}
const keyed = (dim: Dim, rows: { key: string; visitors: number; pageviews: number; events: number }[], total: number) =>
  rows.map((r) => ({ [dim === "path" ? "path" : "key"]: r.key === "" ? "(none)" : r.key, visitors: r.visitors, ...(dim === "event_name" ? { events: r.events } : { pageviews: r.pageviews }),
    ...(total ? { share_pct: round((100 * (dim === "event_name" ? r.events : r.visitors)) / total) } : {}) }));

function smallNote(cur: number, prev: number): string[] {
  const n: string[] = [];
  if (cur < SMALL || prev < SMALL) n.push(`Small numbers (${cur} vs ${prev} visitors): changes of this size are mostly noise; do not draw conclusions from the percentage.`);
  return n;
}

// -------------------------------------------------------------------------------------------- calls

export async function callTool(name: string, a: Args, b: AgentBackend): Promise<unknown> {
  const now = b.nowUs();
  if (name === "sites") {
    return { tz: b.tz, today: localDate(now, b.tz), default_site: b.sites.length === 1 ? b.sites[0] : null,
      sites: b.sites.map((site) => ({ site, tz: b.tz, dashboard: b.dashboard(site) })) };
  }
  if (name === "overview") {
    const site = siteArg(a, b), period = periodArg(a), filters = filtersArg(a);
    const o = await b.overview(site, { period, filters }, now);
    const t = o.totals, p = o.prev, hourly = o.range.granularity === "hour";
    return {
      site, tz: b.tz, as_of: localIso(now, b.tz),
      period: { name: period, from: o.range.from, to: o.range.to, granularity: o.range.granularity },
      compared_with: { from: o.range.prevFrom, to: o.range.prevTo, ...(o.range.partial ? { clipped_to_same_time_of_day: true } : {}) },
      ...(filters.length ? { filters: Object.fromEntries(filters.map((f) => [f.dim, f.value])) } : {}),
      totals: nice(t), previous: nice(p),
      change: { visitors: change(t.visitors, p.visitors), pageviews: change(t.pageviews, p.pageviews), sessions: change(t.sessions, p.sessions) },
      series: o.series.map((x, i) => ({ [hourly ? "hour" : "date"]: hourly ? x.t.slice(11, 16) : x.t.slice(0, 10), visitors: x.visitors, pageviews: x.pageviews, previous_visitors: o.prevSeries[i]?.visitors ?? 0 }))
        .filter((_, i) => !hourly || o.series[i].t.slice(0, 13) <= localIso(now, b.tz).slice(0, 13)), // today: up to now only
      top: {
        pages: keyed("path", o.lists.path.rows.slice(0, 5), t.visitors),
        referrers: keyed("ref_host", o.lists.ref_host.rows.slice(0, 5), t.visitors),
        countries: keyed("country", o.lists.country.rows.slice(0, 5), t.visitors),
      },
      notes: [...smallNote(t.visitors, p.visitors), "Visitors are counted per day: in a multi-day total a returning reader counts once per day.", "Referrer \"(none)\" = direct, apps and private links."],
    };
  }
  if (name === "list") {
    const site = siteArg(a, b), dim = dimArg(a.dim), period = periodArg(a), filters = filtersArg(a);
    const limit = intArg(a.limit, 10, 1, 100, "limit");
    if (a.search !== undefined && (typeof a.search !== "string" || a.search.length > 200)) throw new ToolError("bad_argument", "search must be a string of at most 200 chars.", "A case-insensitive substring of the key.");
    const r = ranges(period, b.tz, now);
    const pg = await b.list(site, { period, filters }, dim, limit, (a.search as string) ?? "", now);
    const sum = pg.rows.reduce((s, x) => s + (dim === "event_name" ? x.events : x.visitors), 0);
    return { site, tz: b.tz, period: { name: period, from: r.from, to: r.to }, dim, ...(filters.length ? { filters: Object.fromEntries(filters.map((f) => [f.dim, f.value])) } : {}),
      distinct_keys: pg.total, shown: pg.rows.length, rows: keyed(dim, pg.rows, 0).map((x, i) => ({ rank: i + 1, ...x })),
      notes: [`Rows are ranked by ${dim === "event_name" ? "events" : "visitors"}; ${sum} counted in the shown rows.`, ...(dim === "country" ? ["Countries are ISO 3166-1 alpha-2 codes."] : [])] };
  }
  if (name === "realtime") {
    const site = siteArg(a, b);
    const r = await b.realtime(site, now);
    return { site, tz: b.tz, as_of: localIso(now, b.tz), window_minutes: 5, visitors: r.visitors, pages: r.pages.map((x) => ({ path: x.key, visitors: x.visitors })) };
  }
  if (name === "export_day") return exportDay(siteArg(a, b), a, b, now);
  throw new ToolError("unknown_tool", `No tool ${JSON.stringify(name)}.`, "Call tools/list.", TOOLS.map((t) => t.name));
}

/** humble-day/1: one local day, aggregated (the raw-event NDJSON export is GET /api/v1/export?day=, docs/INSTALL-CONTRACT.md) */
async function exportDay(site: string, a: Args, b: AgentBackend, now: number) {
  const today = localDate(now, b.tz);
  const date = a.date ?? addDays(today, -1);
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date) throw new ToolError("bad_argument", `date ${JSON.stringify(a.date)} is not a local date.`, `Use YYYY-MM-DD, e.g. "${addDays(today, -1)}" (yesterday in ${b.tz}).`);
  if (date > today) throw new ToolError("bad_argument", `date ${date} is in the future (today is ${today} in ${b.tz}).`, "Pick today or an earlier day.");
  const limit = intArg(a.limit, 100, 1, 1000, "limit");
  const from = localMidnight(date, b.tz), to = localMidnight(addDays(date, 1), b.tz);
  const base = { site, tz: b.tz, from, to };
  const qs: Query[] = [{ ...base, id: "totals" }, { ...base, id: "hours", group_by: "time:hour" },
    ...DIMS.map((d) => ({ ...base, id: "list:" + d, group_by: d, order_by: d === "event_name" ? "events" : "visitors", limit: 0 }))];
  const rows = await b.query(site, qs);
  const t = rows[0][0] ?? {};
  const totals: Totals = { visitors: t.visitors ?? 0, pageviews: t.pageviews ?? 0, sessions: t.sessions ?? 0, bounces: t.bounces ?? 0, duration_us: t.duration_us ?? 0, events: t.events ?? 0 };
  const byHour = new Map<string, any>(rows[1].map((r: any) => [String(r.key).slice(11, 13), r]));
  const lists: Record<string, unknown[]> = {}, distinct: Record<string, number> = {};
  DIMS.forEach((d, i) => {
    const all = (rows[2 + i] as any[]).filter((r) => d !== "event_name" || r.key !== "");
    distinct[d] = all.length;
    lists[d] = all.slice(0, limit).map((r) => ({ key: r.key, visitors: r.visitors, pageviews: r.pageviews, events: r.events }));
  });
  return {
    format: "humble-day/1", site, tz: b.tz, date, from: localIso(from, b.tz), to: localIso(to, b.tz), complete: to <= now,
    totals: nice(totals),
    hours: Array.from({ length: 24 }, (_, h) => { const r = byHour.get(pad(h)); return { hour: pad(h), visitors: r?.visitors ?? 0, pageviews: r?.pageviews ?? 0 }; }),
    lists, distinct_keys: distinct, truncated: Object.values(distinct).some((n) => n > limit),
  };
}

// ----------------------------------------------------------------------------------------- protocol

interface Rpc { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }
const rpcErr = (id: Rpc["id"], code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id", "access-control-allow-methods": "POST, OPTIONS" };
const out = (v: unknown, status = 200) => new Response(v === null ? null : JSON.stringify(v), { status, headers: { ...(v === null ? {} : { "content-type": "application/json" }), "cache-control": "no-store", ...cors } });

/** who may call tools: "owner", "read", or null (no or bad token); called only for tools/call */
export type Auth = () => Promise<"owner" | "read" | null>;

/** POST /api/mcp: one JSON-RPC message (or a batch). Answers JSON, never SSE; no sessions. */
export async function handleMcp(req: Request, auth: Auth, backend: () => AgentBackend): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return new Response(JSON.stringify({ code: "method_not_allowed", message: "MCP here is POST only (streamable HTTP, JSON answers, no SSE stream).", hint: "POST a JSON-RPC message." }), { status: 405, headers: { "content-type": "application/json", allow: "POST, OPTIONS", ...cors } });
  let body: unknown;
  try {
    const text = await req.text();
    if (text.length > 65_536) return out(rpcErr(null, -32600, "message too large"), 413);
    body = JSON.parse(text);
  } catch {
    return out(rpcErr(null, -32700, "parse error: the body is not JSON"), 400);
  }
  const msgs = Array.isArray(body) ? body : [body];
  const answers: unknown[] = [];
  for (const m of msgs as Rpc[]) {
    const a = await one(m, auth, backend);
    if (a) answers.push(a);
  }
  if (!answers.length) return out(null, 202); // notifications and responses only
  return out(Array.isArray(body) ? answers : answers[0]);
}

async function one(m: Rpc, auth: Auth, backend: () => AgentBackend): Promise<unknown | null> {
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return rpcErr(null, -32600, "invalid request: a JSON-RPC 2.0 object");
  if (typeof m.method !== "string") return null; // a response from the client
  const isNote = m.id === undefined || m.method.startsWith("notifications/");
  if (isNote) return null;
  const id = m.id;
  switch (m.method) {
    case "initialize": {
      const asked = m.params?.protocolVersion;
      return { jsonrpc: "2.0", id, result: {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "humble", title: "humble analytics", version: MCP_VERSION },
        instructions: INSTRUCTIONS,
      } };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      const name = m.params?.name, args = m.params?.arguments ?? {};
      if (typeof name !== "string") return rpcErr(id, -32602, "params.name: the tool name", { valid_values: TOOLS.map((t) => t.name) });
      if (!TOOLS.some((t) => t.name === name)) return rpcErr(id, -32602, `unknown tool ${name}`, { code: "unknown_tool", valid_values: TOOLS.map((t) => t.name) });
      const role = await auth();
      if (!role) return toolResult(id, new ToolError("unauthorized", "This MCP endpoint needs a read token.", "Send Authorization: Bearer <read token> (or ?key=<read token>). Create one with `npx humble token create`; the installer registers it with Claude Code."), true);
      if (typeof args !== "object" || Array.isArray(args)) return toolResult(id, new ToolError("bad_argument", "arguments must be an object.", "Example: {\"period\": \"7d\"}."), true);
      try {
        return toolResult(id, await callTool(name, args, backend()), false);
      } catch (e) {
        if (e instanceof ToolError) return toolResult(id, e, true);
        return toolResult(id, new ToolError("internal", String((e as Error)?.message ?? e).slice(0, 300), "Retry once; if it persists, check the Worker logs."), true);
      }
    }
    default:
      return rpcErr(id, -32601, `method ${m.method} not found`, { valid_values: ["initialize", "ping", "tools/list", "tools/call"] });
  }
}

function toolResult(id: Rpc["id"], v: unknown, isError: boolean) {
  const data = v instanceof ToolError ? v.toJSON() : v;
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: isError ? { error: data } : data, isError } };
}
