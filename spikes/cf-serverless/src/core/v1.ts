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

export const DIMS = ["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name"] as const;
export type Dim = (typeof DIMS)[number];
/** v0.5 (M8, list only): the URLs of outbound-link clicks and file downloads, from the custom events the tracker
 *  sends with data-outbound / data-files (props {"url": ...}; grouped by the raw props on the core's scan path) */
export const LINK_DIMS = { outbound: "Outbound Link: Click", download: "File Download" } as const;
export type LinkDim = keyof typeof LINK_DIMS;
export type Period = "today" | "7d" | "30d";
export interface Filter { dim: Dim; value: string }
export interface V1Query { period: Period; filters: Filter[] }
export interface Totals { visitors: number; pageviews: number; sessions: number; bounces: number; duration_us: number; events: number }
export interface Point extends Totals { t: string }
export interface Row { key: string; visitors: number; pageviews: number; events: number }
export interface ListPage { rows: Row[]; total: number }
export interface Overview {
  range: { from: string; to: string; prevFrom: string; prevTo: string; granularity: "hour" | "day"; partial: boolean };
  totals: Totals; prev: Totals; series: Point[]; prevSeries: Point[]; lists: Record<Dim, ListPage>;
}
export interface Realtime { visitors: number; pages: Row[] }
export interface Config { site: string; tz: string; today: string }

/** bump when v1 answers to the same data may change (the combined etag) */
export const V1_VERSION = "1";
const TOP = 10;
const MAX_LIST = 1000;
const CLIP_US = 300_000_000;
const DAY_MS = 86_400_000;

export class V1Error extends Error {}

// ------------------------------------------------------------------------------------------- parsing

function readQuery(b: any): V1Query {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new V1Error("body: a JSON object");
  const period = b.period ?? "7d";
  if (period !== "today" && period !== "7d" && period !== "30d") throw new V1Error("period: today, 7d or 30d");
  const fs = b.filters ?? [];
  if (!Array.isArray(fs) || fs.length > DIMS.length) throw new V1Error("filters: an array, one per dimension");
  const seen = new Set<string>();
  const filters = fs.map((f: any) => {
    if (!f || typeof f !== "object" || !(DIMS as readonly string[]).includes(f.dim)) throw new V1Error("filters: {dim, value} with dim one of " + DIMS.join(", "));
    if (typeof f.value !== "string" || f.value.length > 1000) throw new V1Error("filters: value a string (\"\" = none), at most 1000 chars");
    if (seen.has(f.dim)) throw new V1Error("filters: one value per dimension");
    seen.add(f.dim);
    return { dim: f.dim as Dim, value: f.value };
  });
  return { period, filters };
}

export interface OverviewReq { kind: "overview"; q: V1Query; rt: boolean; have: string | null; now: number | null }
export interface ListReq { kind: "list"; q: V1Query; dim: Dim | LinkDim; limit: number; search: string; now: number | null }
export type V1Req = OverviewReq | ListReq | { kind: "realtime"; now: number | null };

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
  if (!(DIMS as readonly string[]).includes(b.dim) && !Object.hasOwn(LINK_DIMS, b.dim)) throw new V1Error("dim: one of " + [...DIMS, ...Object.keys(LINK_DIMS)].join(", "));
  const limit = b.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw new V1Error(`limit: 1-${MAX_LIST}`);
  const search = b.search ?? "";
  if (typeof search !== "string" || search.length > 200) throw new V1Error("search: a string, at most 200 chars");
  return { kind: "list", q, dim: b.dim, limit, search, now: readNow(b.now, testMode) };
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

interface Ranges { from: string; to: string; prevFrom: string; prevTo: string; days: number; fromUs: number; toUs: number; prevFromUs: number; prevClipUs: number }

export function ranges(period: Period, tz: string, nowUs: number): Ranges {
  const today = localDate(nowUs, tz);
  const days = period === "today" ? 1 : period === "7d" ? 7 : 30;
  const from = addDays(today, 1 - days), prevFrom = addDays(from, -days), prevTo = addDays(from, -1);
  const fromUs = localMidnight(from, tz), toUs = localMidnight(addDays(today, 1), tz), prevFromUs = localMidnight(prevFrom, tz);
  // the same time of day, `days` local days earlier (rounded down to 5 minutes)
  const elapsed = Math.floor((nowUs - localMidnight(today, tz)) / CLIP_US) * CLIP_US;
  const prevClipUs = Math.min(fromUs, localMidnight(addDays(today, -days), tz) + elapsed);
  return { from, to: today, prevFrom, prevTo, days, fromUs, toUs, prevFromUs, prevClipUs };
}

const coreFilters = (q: V1Query) => q.filters.map((f) => ({ dim: f.dim, op: "eq", values: [f.value] }));

/** the buckets of a range, as the core keys them ("YYYY-MM-DDTHH:MM", local) */
function buckets(first: string, days: number, hourly: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(first, i);
    if (hourly) for (let h = 0; h < 24; h++) out.push(`${d}T${pad(h)}:00`);
    else out.push(`${d}T00:00`);
  }
  return out;
}
function series(keys: string[], rows: any[]): Point[] {
  const by = new Map<string, Totals>();
  for (const r of rows) {
    const k = String(r.key).slice(0, 13) + ":00"; // a :30 zone still lands in its hour
    const t = by.get(k) ?? { ...ZERO };
    for (const m of Object.keys(ZERO) as (keyof Totals)[]) t[m] += r[m] ?? 0;
    by.set(k, t);
  }
  return keys.map((k) => ({ t: k, ...(by.get(k) ?? ZERO) }));
}
/** a full list (limit 0, the core's order) -> top rows + distinct keys; event_name without "" */
function page(dim: Dim, rows: any[], limit: number, search = ""): ListPage {
  let rs = dim === "event_name" ? rows.filter((r) => r.key !== "") : rows;
  if (search) {
    const s = search.toLowerCase();
    rs = rs.filter((r) => String(r.key).toLowerCase().includes(s));
  }
  return { rows: rs.slice(0, limit).map(rowOf), total: rs.length };
}

const orderOf = (d: Dim) => (d === "event_name" ? "events" : "visitors");

export function planOverview(site: string, tz: string, nowUs: number, q: V1Query): Plan<Overview> & { r: Ranges } {
  const r = ranges(q.period, tz, nowUs);
  const hourly = q.period === "today";
  const base = { site, tz, filters: coreFilters(q) };
  const g = hourly ? "time:hour" : "time:day";
  const queries: Query[] = [
    { ...base, id: "totals", from: r.fromUs, to: r.toUs },
    { ...base, id: "series", from: r.fromUs, to: r.toUs, group_by: g },
    { ...base, id: "prev", from: r.prevFromUs, to: r.prevClipUs },
    { ...base, id: "prevSeries", from: r.prevFromUs, to: r.fromUs, group_by: g },
    ...DIMS.map((d) => ({ ...base, id: "list:" + d, from: r.fromUs, to: r.toUs, group_by: d, order_by: orderOf(d), limit: 0 })),
  ];
  return {
    r, queries,
    assemble(rows) {
      const lists = {} as Record<Dim, ListPage>;
      DIMS.forEach((d, i) => (lists[d] = page(d, rows[4 + i], TOP)));
      return {
        range: { from: r.from, to: r.to, prevFrom: r.prevFrom, prevTo: r.prevTo, granularity: hourly ? "hour" : "day", partial: true },
        totals: totalsOf(rows[0][0]),
        prev: totalsOf(rows[2][0]),
        series: series(buckets(r.from, r.days, hourly), rows[1]),
        prevSeries: series(buckets(r.prevFrom, r.days, hourly), rows[3]),
        lists,
      };
    },
  };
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

export function planList(site: string, tz: string, nowUs: number, x: ListReq): Plan<ListPage> {
  const r = ranges(x.q.period, tz, nowUs);
  if (x.dim in LINK_DIMS) {
    const name = LINK_DIMS[x.dim as LinkDim];
    const filters = [...coreFilters(x.q), { dim: "event_name", op: "eq", values: [name] }];
    return {
      queries: [{ site, tz, filters, id: "list:" + x.dim, from: r.fromUs, to: r.toUs, group_by: "props", order_by: "events", limit: 0 }],
      assemble(rows) {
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
        const total = rs.length;
        return { rows: rs.slice(0, x.limit), total };
      },
    };
  }
  const dim = x.dim as Dim;
  return {
    queries: [{ site, tz, filters: coreFilters(x.q), id: "list:" + dim, from: r.fromUs, to: r.toUs, group_by: dim, order_by: orderOf(dim), limit: 0 }],
    assemble: (rows) => page(dim, rows[0], x.limit, x.search),
  };
}

export const realtimeOf = (rt: { totals: any; pages: any[] }): Realtime => ({ visitors: rt.totals?.visitors ?? 0, pages: rt.pages.map(rowOf) });

export const configOf = (site: string, tz: string, nowUs: number): Config => ({ site, tz, today: localDate(nowUs, tz) });

/** one etag for a whole answer: its queries' etags (data identity) and the v1 version */
export const combinedEtag = (etags: string[]) => hash64(V1_VERSION + ";" + etags.join(";"));
