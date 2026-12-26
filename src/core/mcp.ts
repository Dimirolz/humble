// The agent door: a minimal MCP server (streamable HTTP, JSON answers, stateless) over
// the same v1 plans the dashboard uses. The host supplies an AgentBackend
// (src/adapters/cloudflare/agent.ts forwards to the site's Durable Object) and an auth check.
//
// Rules for answers (docs/INSTALL.md "Agents"):
//   - small, named JSON: no positional arrays, top lists capped (default 10), derived rates computed here;
//   - every answer names the site, the time zone and the resolved local dates (no "7d" left for the agent to guess);
//   - overview always carries the comparison period and the change;
//   - errors are {code, message, hint, valid_values?}: a tool error (isError) for bad arguments, JSON-RPC
//     errors only for protocol faults;
//   - initialize, tools/list and ping need no data and no token check against storage.
import { LIST_DIMS as ALL_LIST_DIMS, AGENT_DIMS, FILTER_DIMS, LINK_DIMS, PERIODS as V1_PERIODS, MAX_DAYS, V1Error, readQuery, addDays, localDate, localMidnight,
  type Dim, type ListDim, type Filter, type ListPage, type Overview, type Period, type Realtime, type Totals, type V1Query } from "./v1.ts";
import { CHANNELS } from "./names.ts";
import type { AskChannels } from "./channels.ts";
import type { Query } from "./engine.ts";
import { offsetMs } from "./tz.ts";
import { NOTE_TOOLS, NoteError, callNoteTool, type Note, type NoteBackend } from "./notes.ts";
import { QUERY_TOOL, RAW_TOOL, runQueryTool, runRawTool } from "./agentq.ts";
import { can, type Role } from "./scopes.ts";
import { table } from "./text.ts";

export const MCP_VERSION = "0.5.0";
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** the v1 presets (src/core/v1.ts); a custom range is from/to instead */
export const PERIODS: Period[] = [...V1_PERIODS];
/** the list tool's dimensions (the AI agents have their own tool, `agents`) */
const LIST_DIMS: readonly ListDim[] = ALL_LIST_DIMS.filter((d) => !(AGENT_DIMS as readonly string[]).includes(d));
/** dimensions an agent may name, with friendlier aliases */
const ALIAS = table<ListDim>({ page: "path", pages: "path", referrer: "ref_host", referrers: "ref_host", source: "ref_host", sources: "ref_host",
  utm: "utm_source", campaign: "utm_campaign", campaigns: "utm_campaign", medium: "utm_medium", term: "utm_term", content: "utm_content",
  countries: "country", cities: "city", browsers: "browser", devices: "device", event: "event_name", events: "event_name", entry: "entry_page", exit: "exit_page",
  channels: "channel", hosts: "host", hostname: "host", browser_versions: "browser_version", os_versions: "os_version",
  outbound_links: "outbound", outbound_link: "outbound", links: "outbound", downloads: "download", files: "download" });
const DIM_HELP = "path, entry_page, exit_page, ref_host (referrer host), channel (Direct/Search/Social/Email/AI assistants/Referral/Paid), " +
  "utm_source/utm_medium/utm_campaign/utm_term/utm_content, country (ISO code), city, browser, browser_version, os, os_version, device, host, " +
  "event_name, outbound (clicked outbound URLs), download (downloaded file URLs)";
const SMALL = 50;

export interface AgentBackend {
  sites: string[];
  tz: string;
  nowUs(): number;
  /** the dashboard URL of a site (no key in it) */
  dashboard(site: string): string;
  overview(site: string, q: V1Query, nowUs: number): Promise<Overview & { dropped?: { today: Drops; period: Drops }; annotations?: Note[]; agents?: AgentsOut | null }>;
  list(site: string, q: V1Query, dim: ListDim, limit: number, search: string, channel: string | null, nowUs: number, ext?: { agent: string | null }): Promise<ListPage>;
  realtime(site: string, nowUs: number): Promise<Realtime>;
  /** annotations (src/core/notes.ts) of one site, as the caller's key may use them */
  notes?(site: string): NoteBackend;
  /** raw core queries (export_day, query) answered in one storage request */
  query(site: string, qs: Query[]): Promise<any[][]>;
  /** the channels of referrer hosts and utm_mediums (query) */
  channels: AskChannels;
  /** the site's first local date with data (period "all" of query / raw_export) */
  first?(site: string): Promise<string | null>;
  /** the API base the raw day files hang off, e.g. https://blog.example.com/_a (raw_export) */
  apiBase?: string;
}
export type Args = Record<string, unknown>;
export type ToolErrorT = typeof ToolError;
export type RangeArgFn = (a: Args) => V1Query;

/** bot hits dropped before storage, by reason (ua, nojs, asn) and total; CF adapter */
export type Drops = Record<string, number>;
/** the overview's AI agents block (src/adapters/do/sitelog.ts AgentsBlock) */
export interface AgentsSumOut { hits: number; events: number; visitors: number | null }
export interface AgentsOut extends AgentsSumOut { prev: AgentsSumOut; top: { key: string; name: string; hits: number; events: number; visitors: number | null }[]; agents_total: number; pages: { key: string; hits: number; agents: number; title?: string }[]; pages_total: number }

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
const periodProp = { type: "string", enum: PERIODS, default: "7d", description: "today = local midnight to now (hourly); yesterday; 7d / 30d / 90d = the last N local days including today; 12mo = from the 1st of the month 11 months back; all = since the first day with data. Or leave it out and give from/to." };
const fromProp = { type: "string", description: `Custom range start, a local date YYYY-MM-DD (with to; at most ${MAX_DAYS} days).` };
const toProp = { type: "string", description: "Custom range end, a local date YYYY-MM-DD, inclusive." };
const granProp = { type: "string", enum: ["hour", "day", "week", "month"], description: "Series buckets. Default: hour for 1 day, day up to 62 days, week up to 200, then month." };
const filtersProp = { type: "object", additionalProperties: { type: "string" }, description: `Exact-match filters, ANDed, one value per dimension, e.g. {"path": "/posts/x/", "country": "DE"}. "" means none/direct. Dimensions: ${FILTER_DIMS.join(", ")}.` };
const rangeProps = { period: periodProp, from: fromProp, to: toProp };

export const TOOLS = [
  { name: "sites", title: "Sites", description: "The sites this install counts, with their time zone, today's local date and dashboard URL. Call first if you do not know the hostname.",
    inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "overview", title: "Overview with comparison", description: "Totals (visitors, pageviews, sessions, bounce rate, average visit, events) for a period AND the previous period of the same length, the change, a series (hour/day/week/month buckets by range length), the top 5 pages, channels, referrers and countries, and the bot hits dropped. Compare before concluding: the previous period is always included.",
    inputSchema: { type: "object", properties: { site: siteProp, ...rangeProps, granularity: granProp, filters: filtersProp } }, annotations: { readOnlyHint: true } },
  { name: "list", title: "Top list", description: "One ranked list (by visitors; events, outbound and download by count) for a period, with each row's share. Use for 'top pages', 'where do visitors come from' (dim channel, or ref_host), 'which countries / cities', 'which campaigns', 'which links were clicked'. With dim channel plus channel, the referrers and mediums inside that channel.",
    inputSchema: { type: "object", required: ["dim"], properties: { site: siteProp, dim: { type: "string", enum: [...LIST_DIMS], description: DIM_HELP },
      ...rangeProps, filters: filtersProp, channel: { type: "string", enum: [...CHANNELS], description: "With dim channel: list this channel's parts (referrer hosts and utm_mediums) instead of the channels." },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 10 }, search: { type: "string", description: "case-insensitive substring of the key" } } }, annotations: { readOnlyHint: true } },
  { name: "agents", title: "AI agents", description: "AI agents (agentic browsers, AI assistants and automated browsers that ran the tracker) for a period: who they were, how many page views and visitors, and the pages they read and the events they sent. They are counted apart from the human numbers (never in visitors or pageviews). Give `agent` (an id from this tool) for one agent's pages and events.",
    inputSchema: { type: "object", properties: { site: siteProp, ...rangeProps, agent: { type: "string", description: "an agent id (the `agent` field of a row), e.g. \"chatgpt\" or \"webdriver\"" },
      path: { type: "string", description: "only this page (a stored path, e.g. \"/posts/x\")" }, limit: { type: "integer", minimum: 1, maximum: 100, default: 10 } } }, annotations: { readOnlyHint: true } },
  { name: "realtime", title: "Reading now", description: "Visitors in the last 5 minutes and the pages they read.",
    inputSchema: { type: "object", properties: { site: siteProp } }, annotations: { readOnlyHint: true } },
  { name: "export_day", title: "Export one day", description: "Everything about one local day as format humble-day/1: totals, 24 hourly buckets, and every list (path, entry/exit page, referrer, UTM source/medium/campaign/term/content, country, city, browser and version, OS and version, device, host, event) up to `limit` rows each. For archiving or your own analysis. (Raw events: the raw_export tool.)",
    inputSchema: { type: "object", properties: { site: siteProp, date: { type: "string", description: "local date YYYY-MM-DD in the site's time zone; default: yesterday" },
      limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 } } }, annotations: { readOnlyHint: true } },
  QUERY_TOOL,
  RAW_TOOL,
];

const INSTRUCTIONS = "humble: cookieless web analytics for this install's sites. Start with `sites` if unsure of the hostname, then `overview` " +
  "(it always includes the previous period). Rules: compare before concluding; with under ~50 visitors a percentage change is noise, say so; " +
  "known bots are already excluded, visitors are counted per day (a person on two days counts twice in a 7-day total); all dates are local to the site's tz. " +
  "For a slice the fixed tools lack, use `query` (any dimension, filters, time buckets); for questions about sequences or per-visit logic, `raw_export` (needs the raw scope). " +
  "Traffic has three classes: bots (dropped, counted in bots_dropped), AI agents (counted apart: ai_agents in overview, the `agents` tool) and humans (every other number). " +
  "Annotations: when you find the cause of a spike or drop (with evidence: the referrer, page or campaign that moved), write one short note with `annotate` (needs the annotate scope); check `annotations` first, never guess.";

/** tools/list: the read tools (incl. query, raw_export), then the annotation tools (src/core/notes.ts) */
const ALL_TOOLS = [...TOOLS, ...NOTE_TOOLS];

// ----------------------------------------------------------------------------------------- arguments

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

const NEAR = table<string>({ week: "7d", "7 days": "7d", last_7_days: "7d", last_week: "7d", month: "30d", "30 days": "30d", last_30_days: "30d", last_month: "30d",
  day: "today", "90 days": "90d", last_90_days: "90d", quarter: "90d", "3 months": "90d", year: "12mo", "12 months": "12mo", last_year: "12mo", last_12_months: "12mo",
  "1y": "12mo", "365d": "12mo", all_time: "all", "all time": "all", ever: "all", "24h": "today" });

/** period / from / to / granularity -> a v1 query (the same validation as the HTTP API) */
function rangeArg(a: Args, filters: Filter[]): V1Query {
  const p = a.period;
  if (p !== undefined && p !== null && p !== "custom" && (typeof p !== "string" || !(PERIODS as string[]).includes(p))) {
    const near = NEAR.get(String(p).toLowerCase().replace(/^last /, "last_"));
    throw new ToolError("bad_argument", `period ${JSON.stringify(p)} is not supported.`, near ? `Did you mean "${near}"?` : "Use one of valid_values, or from/to dates for a custom range.", PERIODS);
  }
  if ((a.from !== undefined) !== (a.to !== undefined)) throw new ToolError("bad_argument", "from and to go together.", "Give both local dates, e.g. {\"from\": \"2026-01-01\", \"to\": \"2026-03-31\"}, or a period.");
  try {
    return readQuery({ period: p ?? (a.from !== undefined ? undefined : "7d"), from: a.from, to: a.to, granularity: a.granularity ?? undefined, filters: filters.map((f) => ({ dim: f.dim, value: f.value })) });
  } catch (e) {
    if (e instanceof V1Error) throw new ToolError("bad_argument", e.message, "period one of valid_values, or from/to local dates YYYY-MM-DD (from <= to).", PERIODS);
    throw e;
  }
}

function dimArg(v: unknown, what = "dim", allowed: readonly string[] = LIST_DIMS): ListDim {
  const d = typeof v === "string" ? (ALIAS.get(v.toLowerCase()) ?? v.toLowerCase()) : v;
  if (typeof d !== "string" || !allowed.includes(d)) throw new ToolError("bad_argument", `${what} ${JSON.stringify(v)} is not a dimension${what === "dim" ? "" : " you can filter by"}.`, "Use one of valid_values.", [...allowed]);
  return d as ListDim;
}

function filtersArg(a: Args): Filter[] {
  const f = a.filters;
  if (f === undefined || f === null) return [];
  const pairs: [unknown, unknown][] = Array.isArray(f) ? f.map((x: any) => [x?.dim, x?.value]) : typeof f === "object" ? Object.entries(f as object) : [];
  if (!Array.isArray(f) && typeof f !== "object") throw new ToolError("bad_argument", "filters must be an object {dimension: value}.", "Example: {\"path\": \"/about/\"}.");
  const seen = new Set<string>();
  return pairs.map(([k, v]) => {
    const dim = dimArg(k, "filter dimension", FILTER_DIMS) as Dim;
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
/** ranked by events, not visitors */
const byEvents = (dim: string) => dim === "event_name" || Object.hasOwn(LINK_DIMS, dim);
type AnyRow = { key: string; visitors: number; pageviews: number; events: number; title?: string; dim?: string };
// link rows: clicks only (the core counts visitors on pageviews, so a click row would say 0 visitors)
const keyed = (dim: ListDim, rows: AnyRow[], total: number) =>
  rows.map((r) => ({ [dim === "path" ? "path" : Object.hasOwn(LINK_DIMS, dim) ? "url" : "key"]: r.key === "" ? "(none)" : r.key, ...(r.title ? { title: r.title } : {}),
    ...(r.dim ? { via: r.dim } : {}), ...(Object.hasOwn(LINK_DIMS, dim) ? {} : { visitors: r.visitors }), ...(byEvents(dim) ? { [Object.hasOwn(LINK_DIMS, dim) ? "clicks" : "events"]: r.events } : { pageviews: r.pageviews }),
    ...(total ? { share_pct: round((100 * (byEvents(dim) ? r.events : r.visitors)) / total) } : {}) }));
/** the answer's period: preset name (or custom) and the resolved local dates */
const periodOut = (q: V1Query, r: { from: string; to: string; granularity: string; days: number }) => ({ name: q.period, from: r.from, to: r.to, days: r.days, granularity: r.granularity });
/** bot hits dropped before storage: only reasons with hits */
const dropsOut = (d?: Drops) => (d ? Object.fromEntries(Object.entries(d).filter(([, n]) => n > 0)) : undefined);
const CH_NOTE = "Channels count a reader once per channel a day, so channels can add up to more than the visitors; Direct = visitors minus the other channels.";

function smallNote(cur: number, prev: number): string[] {
  const n: string[] = [];
  if (prev === 0 && cur >= SMALL) n.push("The previous period has no data (0 visitors): there is nothing to compare with; compare days inside this period instead.");
  else if (cur < SMALL || prev < SMALL) n.push(`Small numbers (${cur} vs ${prev} visitors): changes of this size are mostly noise; do not draw conclusions from the percentage.`);
  return n;
}

// -------------------------------------------------------------------------------------------- calls

export async function callTool(name: string, a: Args, b: AgentBackend, role: Role = "read"): Promise<unknown> {
  const now = b.nowUs();
  if (name === "sites") {
    return { tz: b.tz, today: localDate(now, b.tz), default_site: b.sites.length === 1 ? b.sites[0] : null,
      sites: b.sites.map((site) => ({ site, tz: b.tz, dashboard: b.dashboard(site) })) };
  }
  if (name === "overview") {
    const site = siteArg(a, b), filters = filtersArg(a), q = rangeArg(a, filters);
    const o = await b.overview(site, q, now);
    const t = o.totals, p = o.prev, hourly = o.range.granularity === "hour";
    return {
      site, tz: b.tz, as_of: localIso(now, b.tz),
      period: periodOut(q, o.range),
      compared_with: { from: o.range.prevFrom, to: o.range.prevTo, ...(o.range.partial ? { clipped_to_same_time_of_day: true } : {}) },
      ...(filters.length ? { filters: Object.fromEntries(filters.map((f) => [f.dim, f.value])) } : {}),
      totals: nice(t), previous: nice(p),
      change: { visitors: change(t.visitors, p.visitors), pageviews: change(t.pageviews, p.pageviews), sessions: change(t.sessions, p.sessions) },
      series: o.series.map((x, i) => ({ [hourly ? "hour" : o.range.granularity === "day" ? "date" : o.range.granularity]: hourly ? x.t.slice(11, 16) : o.range.granularity === "month" ? x.t.slice(0, 7) : x.t.slice(0, 10), visitors: x.visitors, pageviews: x.pageviews, previous_visitors: o.prevSeries[i]?.visitors ?? 0 }))
        .filter((_, i) => !hourly || o.series[i].t.slice(0, 13) <= localIso(now, b.tz).slice(0, 13)), // today: up to now only
      top: {
        pages: keyed("path", o.lists.path.rows.slice(0, 5), t.visitors),
        channels: keyed("channel", o.lists.channel.rows.slice(0, 5), t.visitors),
        referrers: keyed("ref_host", o.lists.ref_host.rows.filter((r) => r.key !== "").slice(0, 5), t.visitors),
        countries: keyed("country", o.lists.country.rows.slice(0, 5), t.visitors),
      },
      ...(o.annotations ? { annotations: o.annotations.map((n) => ({ id: n.id, date: n.date, ...(n.time ? { time: n.time } : {}), text: n.text, by: n.by, author: n.author })) } : {}),
      ...(o.dropped ? { bots_dropped: { period: dropsOut(o.dropped.period), today: dropsOut(o.dropped.today) } } : {}),
      ...(o.agents !== undefined ? { ai_agents: agentsOut(o.agents) } : {}),
      notes: [...smallNote(t.visitors, p.visitors), "Visitors are counted per day: in a multi-day total a returning reader counts once per day.", CH_NOTE,
        ...(o.dropped?.period?.total ? ["bots_dropped: hits not counted (ua = bot user agent, nojs = no JavaScript, asn = cloud network; ua/<name> = a listed bot by name)."] : []),
        ...(o.agents?.hits || o.agents?.events ? ["ai_agents: AI agents and automated browsers that ran the tracker, counted apart; none of them is in totals. Use the agents tool for their pages."] : [])],
    };
  }
  if (name === "list") {
    const site = siteArg(a, b), dim = dimArg(a.dim), filters = filtersArg(a), q = rangeArg(a, filters);
    const limit = intArg(a.limit, 10, 1, 100, "limit");
    if (a.search !== undefined && (typeof a.search !== "string" || a.search.length > 200)) throw new ToolError("bad_argument", "search must be a string of at most 200 chars.", "A case-insensitive substring of the key.");
    let channel: string | null = null;
    if (a.channel !== undefined && a.channel !== null) {
      const c = CHANNELS.find((x) => typeof a.channel === "string" && x.toLowerCase() === a.channel.toLowerCase());
      if (!c) throw new ToolError("bad_argument", `channel ${JSON.stringify(a.channel)} is not a channel.`, "Use one of valid_values.", [...CHANNELS]);
      if (dim !== "channel") throw new ToolError("bad_argument", "channel goes with dim \"channel\".", "Pass {\"dim\": \"channel\", \"channel\": \"" + c + "\"} for its referrers and mediums.");
      channel = c;
    }
    const pg = await b.list(site, q, dim, limit, (a.search as string) ?? "", channel, now);
    const sum = pg.rows.reduce((s, x) => s + (byEvents(dim) ? x.events : x.visitors), 0);
    const notes = [`Rows are ranked by ${byEvents(dim) ? (dim === "event_name" ? "events" : "clicks") : "visitors"}; ${sum} counted in the shown rows.`];
    if (dim === "country") notes.push("Countries are ISO 3166-1 alpha-2 codes.");
    if (dim === "city") notes.push("Cities come from the visitor's network location; filter by country to see one country's cities.");
    if (dim === "channel") notes.push(channel ? "Rows are this channel's referrer hosts (via ref_host) and utm_mediums (via utm_medium); filter by them with list/overview filters." : CH_NOTE);
    if (Object.hasOwn(LINK_DIMS, dim)) notes.push(`Only sites whose snippet has ${dim === "outbound" ? "data-outbound" : "data-files"} report these.`);
    return { site, tz: b.tz, period: periodOut(q, pg.range!), dim, ...(channel ? { channel } : {}), ...(filters.length ? { filters: Object.fromEntries(filters.map((f) => [f.dim, f.value])) } : {}),
      distinct_keys: pg.total, shown: pg.rows.length, rows: keyed(dim, pg.rows, 0).map((x, i) => ({ rank: i + 1, ...x })), notes };
  }
  if (name === "agents") return agentsTool(siteArg(a, b), a, b, now);
  if (name === "realtime") {
    const site = siteArg(a, b);
    const r = await b.realtime(site, now);
    return { site, tz: b.tz, as_of: localIso(now, b.tz), window_minutes: 5, visitors: r.visitors, pages: r.pages.map((x: AnyRow) => ({ path: x.key, ...(x.title ? { title: x.title } : {}), visitors: x.visitors })) };
  }
  if (name === "export_day") return exportDay(siteArg(a, b), a, b, now);
  if (name === "query") return runQueryTool(siteArg(a, b), a, b, now, ToolError, (x) => rangeArg(x, []));
  if (name === "raw_export") return runRawTool(siteArg(a, b), a, b, now, role, ToolError, (x) => rangeArg(x, []));
  throw new ToolError("unknown_tool", `No tool ${JSON.stringify(name)}.`, "Call tools/list.", TOOLS.map((t) => t.name));
}

/** the overview's ai_agents: page views, visitors and events, the change, the top agents and the pages they read */
function agentsOut(g: AgentsOut | null) {
  if (!g) return { unavailable: "AI agents are not split by this filter (only a path filter applies to them)." };
  // none now and none before: two numbers (the overview answer stays small)
  if (!g.hits && !g.events && !g.prev.hits && !g.prev.events) return { page_views: 0, previous: { page_views: 0 } };
  return {
    page_views: g.hits, events: g.events, ...(g.visitors !== null ? { visitors: g.visitors } : {}),
    previous: { page_views: g.prev.hits, events: g.prev.events, ...(g.prev.visitors !== null ? { visitors: g.prev.visitors } : {}) },
    top: g.top.map((x) => ({ agent: x.key, name: x.name, page_views: x.hits, ...(x.events ? { events: x.events } : {}), ...(x.visitors !== null ? { visitors: x.visitors } : {}) })),
    distinct_agents: g.agents_total,
    top_pages: g.pages.map((x) => ({ path: x.key, ...(x.title ? { title: x.title } : {}), page_views: x.hits, agents: x.agents })),
  };
}

/** the agents tool: the agents of a period (or one agent) with their pages and events; three side-table lists */
async function agentsTool(site: string, a: Args, b: AgentBackend, now: number) {
  const limit = intArg(a.limit, 10, 1, 100, "limit");
  if (a.agent !== undefined && (typeof a.agent !== "string" || !a.agent || a.agent.length > 64)) throw new ToolError("bad_argument", "agent must be an agent id.", "Call agents without `agent` and use a row's `agent` field.");
  if (a.path !== undefined && typeof a.path !== "string") throw new ToolError("bad_argument", "path must be a string.", "A stored path, e.g. \"/posts/x\".");
  const q = rangeArg(a, typeof a.path === "string" ? [{ dim: "path", value: a.path }] : []);
  const agent = (a.agent as string | undefined) ?? null;
  const ext = { agent };
  const [ag, pg, ev] = await Promise.all([
    b.list(site, q, "agent", agent ? 1 : limit, "", null, now, ext),
    b.list(site, q, "agent_page", limit, "", null, now, ext),
    b.list(site, q, "agent_event", limit, "", null, now, ext),
  ]);
  const rows = ag.rows as unknown as AgentsOut["top"];
  if (agent && !rows.length) {
    const all = await b.list(site, q, "agent", 100, "", null, now, { agent: null });
    throw new ToolError("unknown_agent", `No hits from agent ${JSON.stringify(agent)} in this period.`, "Use an id from valid_values (agents seen in this period), or a longer period.", (all.rows as unknown as AgentsOut["top"]).map((x) => x.key));
  }
  return {
    site, tz: b.tz, period: periodOut(q, pg.range!), ...(agent ? { agent } : {}), ...(typeof a.path === "string" ? { path: a.path } : {}),
    agents: rows.map((x) => ({ agent: x.key, name: x.name, page_views: x.hits, events: x.events, ...(x.visitors !== null ? { visitors: x.visitors } : {}) })),
    distinct_agents: ag.total,
    pages: (pg.rows as unknown as AgentsOut["pages"]).map((x) => ({ path: x.key, ...(x.title ? { title: x.title } : {}), page_views: x.hits, agents: x.agents })),
    distinct_pages: pg.total,
    events: (ev.rows as unknown as AgentsOut["pages"]).map((x) => ({ event: x.key, count: x.hits, agents: x.agents })),
    notes: ["AI agents are counted apart from humans: none of these hits is in the visitors or pageviews of overview/list/query.",
      "An agent is named by its User-Agent (AgentCake's lists), a Web Bot Auth signer, or the tracker's automation signals (webdriver = navigator.webdriver; ua-rewritten = a User-Agent rewritten in an automated Chromium).",
      "Visitors: distinct agent browsers per day (the same daily-salted hash as human visitors), summed over days."],
  };
}

/** the lists of humble-day/1: every dimension a filter can use (channel is derived; see the list tool) */
const DAY_DIMS: readonly Dim[] = FILTER_DIMS;

/** humble-day/1: one local day, aggregated (the raw-event NDJSON export is GET /api/v1/export?day=, docs/INSTALL.md) */
async function exportDay(site: string, a: Args, b: AgentBackend, now: number) {
  const today = localDate(now, b.tz);
  const date = a.date ?? addDays(today, -1);
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date) throw new ToolError("bad_argument", `date ${JSON.stringify(a.date)} is not a local date.`, `Use YYYY-MM-DD, e.g. "${addDays(today, -1)}" (yesterday in ${b.tz}).`);
  if (date > today) throw new ToolError("bad_argument", `date ${date} is in the future (today is ${today} in ${b.tz}).`, "Pick today or an earlier day.");
  const limit = intArg(a.limit, 100, 1, 1000, "limit");
  const from = localMidnight(date, b.tz), to = localMidnight(addDays(date, 1), b.tz);
  const base = { site, tz: b.tz, from, to };
  const qs: Query[] = [{ ...base, id: "totals" }, { ...base, id: "hours", group_by: "time:hour" },
    ...DAY_DIMS.map((d) => ({ ...base, id: "list:" + d, group_by: d, order_by: d === "event_name" ? "events" : "visitors", limit: 0 }))];
  const rows = await b.query(site, qs);
  const t = rows[0][0] ?? {};
  const totals: Totals = { visitors: t.visitors ?? 0, pageviews: t.pageviews ?? 0, sessions: t.sessions ?? 0, bounces: t.bounces ?? 0, duration_us: t.duration_us ?? 0, events: t.events ?? 0 };
  const byHour = new Map<string, any>(rows[1].map((r: any) => [String(r.key).slice(11, 13), r]));
  const lists: Record<string, unknown[]> = {}, distinct: Record<string, number> = {};
  DAY_DIMS.forEach((d, i) => {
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

/** who may call tools: "owner", a token's scope (src/core/scopes.ts), or null (no or bad token); called only for tools/call */
export type { Role } from "./scopes.ts";
export type Auth = () => Promise<Role | null>;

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
      return { jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } };
    case "tools/call": {
      const name = m.params?.name, args = m.params?.arguments ?? {};
      if (typeof name !== "string") return rpcErr(id, -32602, "params.name: the tool name", { valid_values: ALL_TOOLS.map((t) => t.name) });
      if (!ALL_TOOLS.some((t) => t.name === name)) return rpcErr(id, -32602, `unknown tool ${name}`, { code: "unknown_tool", valid_values: ALL_TOOLS.map((t) => t.name) });
      const role = await auth();
      if (!role) return toolResult(id, new ToolError("unauthorized", "This MCP endpoint needs a read token.", "Send Authorization: Bearer <read token> (or ?key=<read token>). Create one with `node ~/humble/cli/humble.mjs token create`; the installer registers it with Claude Code."), true);
      if (typeof args !== "object" || Array.isArray(args)) return toolResult(id, new ToolError("bad_argument", "arguments must be an object.", "Example: {\"period\": \"7d\"}."), true);
      try {
        if (NOTE_TOOLS.some((t) => t.name === name)) {
          const b = backend();
          if (!b.notes) throw new ToolError("unsupported", "This host has no annotations.", "Use the dashboard.");
          const site = siteArg(args, b);
          return toolResult(id, await callNoteTool(name, args, site, b.tz, b.nowUs(), b.notes(site), can(role, "annotate")), false);
        }
        return toolResult(id, await callTool(name, args, backend(), role), false);
      } catch (e) {
        if (e instanceof ToolError) return toolResult(id, e, true);
        if (e instanceof NoteError) return toolResult(id, new ToolError(e.code, e.message, e.hint), true);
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
