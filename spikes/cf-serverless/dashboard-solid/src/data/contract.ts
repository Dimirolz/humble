// The data contract the dashboard needs. Plain JSON, one call per view of the screen, so it can be wired to the
// real API (the DO computes everything; the browser only renders) without touching components. See CONTRACT.md.

export type Dim =
  | "path" | "entry_page" | "exit_page" | "ref_host" | "utm_source"
  | "country" | "browser" | "os" | "device" | "event_name";

/** Today = local midnight to now (hourly buckets); 7d / 30d = the last N local days including today (daily buckets). */
export type Period = "today" | "7d" | "30d";

/** One filter per dimension; filters are ANDed. value "" means "(none)" (direct traffic, no UTM, ...). */
export interface Filter { dim: Dim; value: string }

export interface Query { period: Period; filters: Filter[] }

/** Sums over the range. Derived metrics are computed by the client:
 *  bounce rate = bounces / sessions, visit duration = duration_us / sessions. */
export interface Totals {
  visitors: number; pageviews: number; sessions: number; bounces: number; duration_us: number; events: number;
}

/** One chart bucket. `t` is the bucket start in the site's time zone: "YYYY-MM-DDTHH:00". */
export interface Point extends Totals { t: string }

/** title: the page's last title (path, entry_page and exit_page rows, when the tracker sent one) */
export interface Row { key: string; visitors: number; pageviews: number; events: number; title?: string }

/** A top list: rows sorted by visitors (events for event_name), and how many distinct keys exist in total. */
export interface ListPage { rows: Row[]; total: number }

export interface Overview {
  range: {
    from: string; to: string;           // local dates "YYYY-MM-DD", inclusive
    prevFrom: string; prevTo: string;   // the comparison range: same length, directly before
    granularity: "hour" | "day";
    /** the range ends "now": prev is clipped to the same elapsed time, so deltas compare like with like */
    partial: boolean;
  };
  totals: Totals;
  prev: Totals;
  series: Point[];      // every bucket of the range, zeros included
  prevSeries: Point[];  // aligned 1:1 with series (bucket i of prev = bucket i of current, shifted)
  lists: Record<Dim, ListPage>; // top 10 per dimension
}

export interface Realtime { visitors: number; pages: Row[] } // last 5 minutes

export interface Config { site: string; tz: string; today: string }

export interface Adapter {
  config(): Promise<Config>;
  /** Everything on the first screen in ONE request (each request costs Worker + DO budget on CF Free). */
  overview(q: Query): Promise<Overview>;
  /** "Show more": the full list for one dimension, optionally searched (substring, case-insensitive). */
  list(q: Query, dim: Dim, opts: { limit: number; search?: string }): Promise<ListPage>;
  realtime(): Promise<Realtime>;
}
