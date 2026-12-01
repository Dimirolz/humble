// The dashboard API v1 (dashboard-solid/CONTRACT.md): one call per screen of the dashboard,
// planned as /api/query queries (src/core/serve.ts) and assembled into the contract's shapes. The Worker parses
// and validates (a bad request is a 400 before any DO request); the site's DO runs the plan through the same
// serveQueries path as /api/query (block cache, etags), so the two can never disagree.
//
// Semantics (CONTRACT.md):
//   - periods are local days in the site's time zone: today = local midnight to now, 24 hourly buckets;
//     7d / 30d = the last N local days including today, daily buckets; every bucket is sent, zeros included;
//   - the previous range has the same length and ends where the current one starts; its totals stop at the
//     same time of day as now (rounded down to 5 minutes, so an unchanged site keeps the same etag for that
//     long); its series covers the full buckets;
//   - lists: top 10 per dimension by visitors (event_name: by events, without the "" key), then key; `total`
//     = distinct keys. The full list is computed in the DO (from the day blocks), only the top rows travel;
//   - list search: a case-insensitive substring of the key, before the limit; total counts the matches;
//   - sums only: derived metrics are the client's.
import type { Query } from "./engine.ts";
import { offsetMs } from "./tz.ts";
import { hash64 } from "./serve.ts";
import { channelRows, CHANNELS, type ChPart } from "./channels.ts";

/** the overview's lists (top 10 each); `channel` is built from ref_host + utm_medium (channels.ts) */
export const DIMS = ["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name"] as const;
/** lists the `list` call serves on top of DIMS: fetched when a tab is opened, not on the first screen */
export const MORE_DIMS = ["channel", "host", "utm_medium", "utm_campaign", "utm_term", "utm_content", "city", "browser_version", "os_version"] as const;
export type Dim = (typeof DIMS)[number] | Exclude<(typeof MORE_DIMS)[number], "channel">;
/** v0.5 (M8, list only): the URLs of outbound-link clicks and file downloads, from the custom events the tracker
 *  sends with data-outbound / data-files (props {"url": ...}; grouped by the raw props on the core's scan path) */
export const LINK_DIMS = { outbound: "Outbound Link: Click", download: "File Download" } as const;
export type LinkDim = keyof typeof LINK_DIMS;
/** v0.6 (list only): AI agents from the DO's side tables, never the event log: the agents, the pages
 *  they read and the custom events they sent (`agent` narrows the last two to one agent). Only a path filter applies. */
export const AGENT_DIMS = ["agent", "agent_page", "agent_event"] as const;
export type AgentDim = (typeof AGENT_DIMS)[number];
export type ListDim = Dim | "channel" | LinkDim | AgentDim;
export const LIST_DIMS: readonly ListDim[] = [...DIMS, ...MORE_DIMS, ...(Object.keys(LINK_DIMS) as LinkDim[]), ...AGENT_DIMS];
/** dimensions a filter can use (channel is not one: it is an OR of hosts and mediums; the link lists are props; agents are side tables) */
export const FILTER_DIMS: readonly Dim[] = LIST_DIMS.filter((d): d is Dim => d !== "channel" && !Object.hasOwn(LINK_DIMS, d) && !(AGENT_DIMS as readonly string[]).includes(d));
/** the path the agent numbers are cut to: null = all paths; undefined = a filter agents cannot follow (country, ...) */
export function agentPath(q: V1Query): string | null | undefined {
  if (q.filters.some((f) => f.dim !== "path")) return undefined;
  return q.filters.find((f) => f.dim === "path")?.value ?? null;
}
export const PERIODS = ["today", "yesterday", "7d", "30d", "90d", "12mo", "all"] as const;
export type Period = (typeof PERIODS)[number] | "custom";
export type Granularity = "hour" | "day" | "week" | "month";
export interface Filter { dim: Dim; value: string }
/** a preset period, or a custom range of local dates (from/to, inclusive); granularity: the server picks one when absent */
export interface V1Query { period: Period; from?: string; to?: string; granularity?: Granularity; filters: Filter[] }
export interface Totals { visitors: number; pageviews: number; sessions: number; bounces: number; duration_us: number; events: number }
export interface Point extends Totals { t: string }
export interface Row { key: string; visitors: number; pageviews: number; events: number; dim?: string }
export interface Range {
  period: Period; from: string; to: string; prevFrom: string; prevTo: string; days: number;
  granularity: Granularity; partial: boolean; tz: string;
}
export interface ListPage { rows: Row[]; total: number; range?: Range }
export type OvDim = (typeof DIMS)[number] | "channel" | "host";
export interface Overview {
  range: Range;
  totals: Totals; prev: Totals; series: Point[]; prevSeries: Point[]; lists: Record<OvDim, ListPage>;
}
export interface Realtime { visitors: number; pages: Row[] }
export interface Config { site: string; tz: string; today: string; sites?: string[] }

/** bump when v1 answers to the same data may change (the combined etag) */
export const V1_VERSION = "2";
const TOP = 10;
const MAX_LIST = 1000;
/** the longest range: 10 years of days */
export const MAX_DAYS = 3660;
const CLIP_US = 300_000_000;
const DAY_MS = 86_400_000;

export class V1Error extends Error {}

// ------------------------------------------------------------------------------------------- parsing

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** a real calendar date "YYYY-MM-DD" from 2000 on */
export function isDate(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_RE.test(s) || s < "2000-01-01" || s > "2099-12-31") return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
export const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY_MS);

const GRANS = ["hour", "day", "week", "month"];
/** the finest granularity allowed for a range of `days` (an answer stays under ~800 buckets) */
export function finest(days: number): Granularity {
  return days <= 7 ? "hour" : days <= 800 ? "day" : "week";
}
const rank = (g: Granularity) => GRANS.indexOf(g);

export function readQuery(b: any): V1Query {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new V1Error("body: a JSON object");
  let period: Period = b.period ?? "7d";
  let from: string | undefined, to: string | undefined;
  if (b.from !== undefined || b.to !== undefined) {
    if (b.period !== undefined && b.period !== "custom") throw new V1Error("period: leave it out (or \"custom\") with from/to");
    if (!isDate(b.from) || !isDate(b.to)) throw new V1Error("from, to: local dates YYYY-MM-DD in the site's time zone, both");
    if (b.from > b.to) throw new V1Error("from: on or before to");
    if (dayDiff(b.from, b.to) + 1 > MAX_DAYS) throw new V1Error(`from..to: at most ${MAX_DAYS} days`);
    period = "custom";
    from = b.from;
    to = b.to;
  } else if (!(PERIODS as readonly string[]).includes(period)) throw new V1Error("period: " + PERIODS.join(", ") + " (or from/to dates)");
  const g = b.granularity;
  if (g !== undefined && g !== null && !GRANS.includes(g)) throw new V1Error("granularity: hour, day, week or month");
  if (g && from && to && rank(g) < rank(finest(dayDiff(from, to) + 1))) throw new V1Error(`granularity: at least ${finest(dayDiff(from, to) + 1)} for ${dayDiff(from, to) + 1} days`);
  const fs = b.filters ?? [];
  if (!Array.isArray(fs) || fs.length > FILTER_DIMS.length) throw new V1Error("filters: an array, one per dimension");
  const seen = new Set<string>();
  const filters = fs.map((f: any) => {
    if (!f || typeof f !== "object" || !(FILTER_DIMS as readonly string[]).includes(f.dim)) throw new V1Error("filters: {dim, value} with dim one of " + FILTER_DIMS.join(", "));
    if (typeof f.value !== "string" || f.value.length > 1000) throw new V1Error("filters: value a string (\"\" = none), at most 1000 chars");
    if (seen.has(f.dim)) throw new V1Error("filters: one value per dimension");
    seen.add(f.dim);
    return { dim: f.dim as Dim, value: f.value };
  });
  return { period, ...(from ? { from, to } : {}), ...(g ? { granularity: g } : {}), filters };
}

export interface OverviewReq { kind: "overview"; q: V1Query; rt: boolean; have: string | null; now: number | null }
export interface ListReq { kind: "list"; q: V1Query; dim: ListDim; limit: number; search: string; channel: string | null; now: number | null; agent?: string | null }
export interface ExportReq { kind: "export"; day: string; now: number | null }
export type V1Req = OverviewReq | ListReq | ExportReq | { kind: "realtime"; now: number | null };

/** test mode only: the clock the request asks for (virtual-time datasets) */
function readNow(v: unknown, testMode: boolean): number | null {
  if (v === undefined || v === null || !testMode) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new V1Error("now: µs since the epoch");
  return v;
}

export function parseOverview(b: any, testMode: boolean): OverviewReq {
  const q = readQuery(b);
  if (b.have !== undefined && b.have !== null && (typeof b.have !== "string" || b.have.length > 64)) throw new V1Error("have: the etag of a previous answer");
  return { kind: "overview", q, rt: b.rt === true, have: b.have ?? null, now: readNow(b.now, testMode) };
}

export function parseList(b: any, testMode: boolean): ListReq {
  const q = readQuery(b);
  if (!(LIST_DIMS as readonly string[]).includes(b.dim)) throw new V1Error("dim: one of " + LIST_DIMS.join(", "));
  const limit = b.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw new V1Error(`limit: 1-${MAX_LIST}`);
  const search = b.search ?? "";
  if (typeof search !== "string" || search.length > 200) throw new V1Error("search: a string, at most 200 chars");
  const channel = b.channel ?? null;
  if (channel !== null && (b.dim !== "channel" || !(CHANNELS as readonly string[]).includes(channel))) throw new V1Error("channel: with dim channel, one of " + CHANNELS.join(", ") + " (its referrers and mediums)");
  const agent = b.agent ?? null;
  if (agent !== null && (!(AGENT_DIMS as readonly string[]).includes(b.dim) || typeof agent !== "string" || !agent || agent.length > 64)) throw new V1Error("agent: with dim agent, agent_page or agent_event, an agent id (the key of a dim agent row)");
  if ((AGENT_DIMS as readonly string[]).includes(b.dim) && agentPath(q) === undefined) throw new V1Error("filters: the agent lists take a path filter only");
  return { kind: "list", q, dim: b.dim, limit, search, channel, now: readNow(b.now, testMode), ...(agent !== null ? { agent } : {}) };
}

/** GET /api/v1/export?day=YYYY-MM-DD (a local date): the raw events of one day as NDJSON */
export function parseExport(day: string | null, now: string | null, testMode: boolean): ExportReq {
  if (!isDate(day)) throw new V1Error("day: a local date YYYY-MM-DD in the site's time zone");
  return { kind: "export", day, now: readNow(now === null ? undefined : +now, testMode) };
}

// --------------------------------------------------------------------------------------- local days

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const isoDay = (ms: number) => { const d = new Date(ms); return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
/** the local date of an instant */
export function localDate(us: number, tz: string): string {
  const ms = Math.floor(us / 1000);
  return isoDay(ms + offsetMs(tz, ms));
}
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return isoDay(Date.UTC(y, m - 1, d) + n * DAY_MS);
}
/** the first day of the month `n` months after the month of `day` */
export function monthStart(day: string, n = 0): string {
  const [y, m] = day.split("-").map(Number);
  return isoDay(Date.UTC(y, m - 1 + n, 1));
}
/** the instant (µs) a local date starts */
export function localMidnight(day: string, tz: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const base = Date.UTC(y, m - 1, d);
  let t = base - offsetMs(tz, base);
  t = base - offsetMs(tz, t);
  return t * 1000;
}

// ------------------------------------------------------------------------------------------ planning

const ZERO: Totals = { visitors: 0, pageviews: 0, sessions: 0, bounces: 0, duration_us: 0, events: 0 };
const totalsOf = (r: any): Totals => ({ visitors: r?.visitors ?? 0, pageviews: r?.pageviews ?? 0, sessions: r?.sessions ?? 0, bounces: r?.bounces ?? 0, duration_us: r?.duration_us ?? 0, events: r?.events ?? 0 });
const rowOf = (r: any): Row => ({ key: r.key, visitors: r.visitors, pageviews: r.pageviews, events: r.events });

export interface Plan<T> {
  queries: Query[];
  /** results aligned with queries (rows) */
  assemble(rows: any[][]): T;
}

export interface Ranges extends Range { fromUs: number; toUs: number; prevFromUs: number; prevClipUs: number; today: string }

/**
 * A query's local dates. Presets end today (12mo: from the 1st of the month 11 months back; all: from `first`, the
 * site's first local date with data). The previous range has the same number of days and ends the day before
 * `from`. When the range reaches today, `partial` is true and prev stops at the same time of day (5-minute steps;
 * empty for a range that starts after today).
 * Granularity: hour for one day, day up to 62 days, week up to 200, then month (or as asked, never finer than finest()).
 */
export function ranges(q: V1Query, tz: string, nowUs: number, first: string | null = null): Ranges {
  const today = localDate(nowUs, tz);
  let from: string, to = today;
  switch (q.period) {
    case "today": from = today; break;
    case "yesterday": from = to = addDays(today, -1); break;
    case "7d": from = addDays(today, -6); break;
    case "30d": from = addDays(today, -29); break;
    case "90d": from = addDays(today, -89); break;
    case "12mo": from = monthStart(today, -11); break;
    case "all": from = first && first < today ? (dayDiff(first, today) < MAX_DAYS ? first : addDays(today, 1 - MAX_DAYS)) : today; break;
    default: from = q.from!; to = q.to!;
  }
  const days = dayDiff(from, to) + 1;
  const auto: Granularity = days === 1 ? "hour" : days <= 62 ? "day" : days <= 200 ? "week" : "month";
  const granularity = q.granularity && rank(q.granularity) >= rank(finest(days)) ? q.granularity : q.granularity ? finest(days) : auto;
  const prevFrom = addDays(from, -days), prevTo = addDays(from, -1);
  const fromUs = localMidnight(from, tz), toUs = localMidnight(addDays(to, 1), tz), prevFromUs = localMidnight(prevFrom, tz);
  const partial = to >= today;
  // the same time of day, `days` local days earlier (rounded down to 5 minutes)
  const elapsed = Math.floor((nowUs - localMidnight(today, tz)) / CLIP_US) * CLIP_US;
  // a range that starts after today has nothing elapsed: its prev totals are empty
  const prevClipUs = !partial ? fromUs : from > today ? prevFromUs : Math.min(fromUs, localMidnight(addDays(today, -days), tz) + elapsed);
  return { period: q.period, from, to, prevFrom, prevTo, days, granularity, partial, tz, fromUs, toUs, prevFromUs, prevClipUs, today };
}
export const rangeOf = (r: Ranges): Range => ({ period: r.period, from: r.from, to: r.to, prevFrom: r.prevFrom, prevTo: r.prevTo, days: r.days, granularity: r.granularity, partial: r.partial, tz: r.tz });

const coreFilters = (fs: Filter[]) => fs.map((f) => ({ dim: f.dim, op: "eq", values: [f.value] }));

/** a range's buckets as day offsets from its first day [start, end), cut at Mondays (week) or the 1st (month) */
export function bucketOffsets(from: string, days: number, g: Granularity): [number, number][] {
  if (g === "hour" || g === "day") return Array.from({ length: days }, (_, i) => [i, i + 1]);
  const out: [number, number][] = [];
  let s = 0;
  for (let i = 1; i <= days; i++) {
    const d = addDays(from, i);
    const cut = i === days || (g === "week" ? new Date(d + "T00:00:00Z").getUTCDay() === 1 : d.endsWith("-01"));
    if (cut) { out.push([s, i]); s = i; }
  }
  return out;
}
/** the series of a range: hourly from time:hour rows, else day rows summed into the buckets (visitors are per day) */
function series(first: string, offs: [number, number][], g: Granularity, rows: any[]): Point[] {
  const by = new Map<string, any>();
  for (const r of rows) {
    const k = String(r.key).slice(0, g === "hour" ? 13 : 10); // a :30 zone still lands in its hour
    const t = by.get(k) ?? { ...ZERO };
    for (const m of Object.keys(ZERO) as (keyof Totals)[]) t[m] += r[m] ?? 0;
    by.set(k, t);
  }
  const out: Point[] = [];
  for (const [a, b] of offs) {
    if (g === "hour") {
      const d = addDays(first, a);
      for (let h = 0; h < 24; h++) out.push({ t: `${d}T${pad(h)}:00`, ...(by.get(`${d}T${pad(h)}`) ?? ZERO) });
      continue;
    }
    const p: Point = { t: addDays(first, a) + "T00:00", ...ZERO };
    for (let i = a; i < b; i++) {
      const x = by.get(addDays(first, i));
      if (x) for (const m of Object.keys(ZERO) as (keyof Totals)[]) p[m] += x[m];
    }
    out.push(p);
  }
  return out;
}
/** a full list (limit 0, the core's order) -> top rows + distinct keys; event_name without "" */
function page(dim: ListDim, rows: any[], limit: number, search = ""): ListPage {
  let rs = dim === "event_name" ? rows.filter((r) => r.key !== "") : rows;
  if (search) {
    const s = search.toLowerCase();
    rs = rs.filter((r) => String(r.key).toLowerCase().includes(s));
  }
  return { rows: rs.slice(0, limit).map((r) => (r.dim ? { ...rowOf(r), dim: r.dim } : rowOf(r))), total: rs.length };
}

const orderOf = (d: Dim) => (d === "event_name" ? "events" : "visitors");

/**
 * The channel list needs the referrers of hits WITHOUT utm_medium (a hit with a medium is classified by it). When the
 * site has no utm_medium at all in the range (most blogs), the plain ref_host list is that list, so the query below is
 * only run then (`second`); otherwise the DO runs it in a second pass (one more block per filtered day).
 */
export interface ChannelPlan { mediumAt: number; hostAt: number; totalsAt: number; second(rows: any[][]): Query | null }
function channelPlan(base: { site: string; tz: string; filters: any[] }, r: Ranges, hostAt: number, mediumAt: number, totalsAt: number): ChannelPlan {
  return {
    mediumAt, hostAt, totalsAt,
    second: (rows) => (rows[mediumAt].some((x: any) => x.key !== "")
      ? { ...base, filters: [...base.filters, { dim: "utm_medium", op: "eq", values: [""] }], id: "list:ref_host:nomedium", from: r.fromUs, to: r.toUs, group_by: "ref_host", order_by: "visitors", limit: 0 }
      : null),
  };
}
const channelsOf = (cp: ChannelPlan, rows: any[][], extra: any[] | null) => channelRows(totalsOf(rows[cp.totalsAt][0]), extra ?? rows[cp.hostAt], rows[cp.mediumAt]);

export type OvPlan = Plan<Overview> & { r: Ranges; ch: ChannelPlan; assembleWith(rows: any[][], extra: any[] | null): Overview };

export function planOverview(site: string, tz: string, nowUs: number, q: V1Query, first: string | null = null): OvPlan {
  const r = ranges(q, tz, nowUs, first);
  const hourly = r.granularity === "hour";
  const base = { site, tz, filters: coreFilters(q.filters) };
  const g = hourly ? "time:hour" : "time:day";
  const listDims = [...DIMS, "host", "utm_medium"] as const;
  const queries: Query[] = [
    { ...base, id: "totals", from: r.fromUs, to: r.toUs },
    { ...base, id: "series", from: r.fromUs, to: r.toUs, group_by: g },
    { ...base, id: "prev", from: r.prevFromUs, to: r.prevClipUs },
    { ...base, id: "prevSeries", from: r.prevFromUs, to: r.fromUs, group_by: g },
    ...listDims.map((d) => ({ ...base, id: "list:" + d, from: r.fromUs, to: r.toUs, group_by: d, order_by: orderOf(d), limit: 0 })),
  ];
  const ch = channelPlan(base, r, 4 + DIMS.indexOf("ref_host"), 4 + listDims.length - 1, 0);
  const offs = bucketOffsets(r.from, r.days, r.granularity);
  const assembleWith = (rows: any[][], extra: any[] | null): Overview => {
    const lists = {} as Record<OvDim, ListPage>;
    DIMS.forEach((d, i) => (lists[d] = page(d, rows[4 + i], TOP)));
    lists.host = page("host", rows[4 + DIMS.length], TOP);
    lists.channel = page("channel", channelsOf(ch, rows, extra).rows, TOP);
    return {
      range: rangeOf(r),
      totals: totalsOf(rows[0][0]),
      prev: totalsOf(rows[2][0]),
      series: series(r.from, offs, r.granularity, rows[1]),
      prevSeries: series(r.prevFrom, offs, r.granularity, rows[3]),
      lists,
    };
  };
  return { r, queries, ch, assembleWith, assemble: (rows) => assembleWith(rows, null) };
}

/** the URL in a link event's props ({"url": ...}); other shapes are shown raw */
function urlOf(props: string): string {
  try {
    const u = JSON.parse(props)?.url;
    return typeof u === "string" ? u : props;
  } catch {
    return props;
  }
}

export type ListPlan = Plan<ListPage> & { ch: ChannelPlan | null; assembleWith(rows: any[][], extra: any[] | null): ListPage };

export function planList(site: string, tz: string, nowUs: number, x: ListReq, first: string | null = null): ListPlan {
  const r = ranges(x.q, tz, nowUs, first);
  const base = { site, tz, filters: coreFilters(x.q.filters) };
  const one = (d: Dim): Query => ({ ...base, id: "list:" + d, from: r.fromUs, to: r.toUs, group_by: d, order_by: orderOf(d), limit: 0 });
  if (Object.hasOwn(LINK_DIMS, x.dim)) {
    const name = LINK_DIMS[x.dim as LinkDim];
    const q: Query = { ...base, filters: [...base.filters, { dim: "event_name", op: "eq", values: [name] }], id: "list:" + x.dim, from: r.fromUs, to: r.toUs, group_by: "props", order_by: "events", limit: 0 };
    const assembleWith = (rows: any[][]): ListPage => {
      // one row per URL (props with other keys or another order would be separate rows of one URL)
      const by = new Map<string, Row>();
      for (const row of rows[0]) {
        const key = urlOf(row.key);
        const o = by.get(key);
        if (o) {
          o.events += row.events;
          o.visitors = Math.max(o.visitors, row.visitors); // a lower bound when one URL has two props shapes
        } else by.set(key, { key, visitors: row.visitors, pageviews: row.pageviews, events: row.events });
      }
      const all = [...by.values()].filter((v) => v.key !== "").sort((a, b) => b.events - a.events || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const s = x.search.toLowerCase();
      const rs = s ? all.filter((v) => v.key.toLowerCase().includes(s)) : all;
      return { rows: rs.slice(0, x.limit), total: rs.length, range: rangeOf(r) };
    };
    return { ch: null, queries: [q], assembleWith, assemble(rows) { return assembleWith(rows); } };
  }
  if (x.dim !== "channel") {
    const dim = x.dim as Dim;
    return { ch: null, queries: [one(dim)], assembleWith: (rows) => ({ ...page(dim, rows[0], x.limit, x.search), range: rangeOf(r) }), assemble(rows) { return this.assembleWith(rows, null); } };
  }
  const ch = channelPlan(base, r, 1, 2, 0);
  const assembleWith = (rows: any[][], extra: any[] | null): ListPage => {
    const c = channelsOf(ch, rows, extra);
    const rs: (Row | ChPart)[] = x.channel ? (c.parts.get(x.channel as any) ?? []) : c.rows;
    return { ...page("channel", rs, x.limit, x.search), range: rangeOf(r) };
  };
  return { ch, queries: [{ ...base, id: "totals", from: r.fromUs, to: r.toUs }, one("ref_host"), one("utm_medium")], assembleWith, assemble: (rows) => assembleWith(rows, null) };
}

export const realtimeOf = (rt: { totals: any; pages: any[] }): Realtime => ({ visitors: rt.totals?.visitors ?? 0, pages: rt.pages.map(rowOf) });

export const configOf = (site: string, tz: string, nowUs: number, sites?: string[] | null): Config => ({ site, tz, today: localDate(nowUs, tz), ...(sites ? { sites } : {}) });

/** one etag for a whole answer: its queries' etags (data identity) and the v1 version */
export const combinedEtag = (etags: string[]) => hash64(V1_VERSION + ";" + etags.join(";"));
