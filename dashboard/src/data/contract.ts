// The data contract the dashboard needs. Plain JSON, one call per view of the screen, so it can be wired to the
// real API (the DO computes everything; the browser only renders) without touching components. See CONTRACT.md.

/** The overview's lists (top 10 each, on the first screen). */
export type OvDim =
  | "path" | "entry_page" | "exit_page" | "ref_host" | "utm_source"
  | "country" | "browser" | "os" | "device" | "event_name" | "host" | "channel";
/** Lists fetched with `list` when their tab is opened. */
/** outbound / download: the URLs of clicked outbound links and downloaded files (opt-in tracker attributes; ranked by clicks, not filters) */
export type LazyDim = "utm_medium" | "utm_campaign" | "utm_term" | "utm_content" | "city" | "browser_version" | "os_version" | "outbound" | "download";
/** lists ranked by events (clicks), not visitors */
export const byEvents = (d: Dim) => d === "event_name" || d === "outbound" || d === "download";
export const isLink = (d: Dim) => d === "outbound" || d === "download";
export type Dim = OvDim | LazyDim;

/** Presets end today; "custom" = Query.from..to (local dates, inclusive). */
export type Period = "today" | "yesterday" | "7d" | "30d" | "90d" | "12mo" | "all" | "custom";
export type Granularity = "hour" | "day" | "week" | "month";

/** One filter per dimension; filters are ANDed. value "" means "(none)" (direct traffic, no UTM, ...). channel is not a filter. */
export interface Filter { dim: Exclude<Dim, "channel" | "outbound" | "download">; value: string }

/** granularity: the dashboard lets the server pick; agents and the differential may ask */
export interface Query { period: Period; from?: string; to?: string; granularity?: Granularity; filters: Filter[] }

/** Sums over the range. Derived metrics are computed by the client:
 *  bounce rate = bounces / sessions, visit duration = duration_us / sessions. */
export interface Totals {
  visitors: number; pageviews: number; sessions: number; bounces: number; duration_us: number; events: number;
}

/** One chart bucket. `t` is the bucket start in the site's time zone: "YYYY-MM-DDTHH:00". */
export interface Point extends Totals { t: string }

/** `dim`: only in a channel's parts (the referrer host or the utm_medium the row is) */
/** `title`: the page's last title (path, entry_page and exit_page rows, when the tracker sent one) */
export interface Row { key: string; visitors: number; pageviews: number; events: number; dim?: "ref_host" | "utm_medium"; title?: string }

export interface Range {
  period: Period;
  from: string; to: string;           // local dates "YYYY-MM-DD", inclusive
  prevFrom: string; prevTo: string;   // the comparison range: same length, directly before
  days: number;
  granularity: Granularity;
  /** the range reaches today: prev is clipped to the same elapsed time, so deltas compare like with like */
  partial: boolean;
  tz: string;
}

/** A top list: rows sorted by visitors (events for event_name), and how many distinct keys exist in total. */
export interface ListPage { rows: Row[]; total: number; range?: Range }

export interface Overview {
  /** the site has never logged a view (lifted from the answer's config.no_data_yet by the adapter): the first-run screen */
  no_data_yet?: true;
  range: Range;
  totals: Totals;
  prev: Totals;
  series: Point[];      // every bucket of the range, zeros included
  prevSeries: Point[];  // aligned 1:1 with series (bucket i of prev = bucket i of current, shifted)
  lists: Record<OvDim, ListPage>; // top 10 per dimension
  /** the period's annotations (N4), oldest first; without a key only the public ones */
  annotations?: Note[];
  /** v0.6: AI agents, counted apart from every number above (never in totals or lists); null: a filter they cannot follow */
  agents?: Agents | null;
}

/** AI agents (agentic browsers, AI assistants and automated browsers that ran the tracker), from the DO's side tables.
 *  hits = page views; visitors = distinct agent browsers per day, summed (null under a path filter). Outside the etag. */
export interface AgentSum { hits: number; events: number; visitors: number | null }
export interface AgentRow { key: string; name: string; hits: number; events: number; visitors: number | null }
export interface AgentPage { key: string; hits: number; agents: number; title?: string }
export interface Agents extends AgentSum { prev: AgentSum; top: AgentRow[]; agents_total: number; pages: AgentPage[]; pages_total: number; path?: string }

/** An annotation (src/core/notes.ts): a dated note by the owner or an agent */
export interface Note {
  id: number; date: string; time?: string; text: string; url?: string;
  author: string; by: "owner" | "agent"; visibility: "private" | "public"; created: string; updated: string;
}
/** the fields the owner sends (url/time null clears them on an update) */
export interface NoteEdit { date?: string; time?: string | null; text?: string; url?: string | null; visibility?: "private" | "public" }

export interface Realtime { visitors: number; pages: Row[] } // last 5 minutes

/** sites: every site of this Worker (the first is the default), when it has a list;
 *  no_data_yet: in the overview's config only, the site has never logged a view (the first-run screen) */
/** can_annotate (overview config only): the key may write notes; can_publish: it is the owner key (public notes) */
export interface Config { site: string; tz: string; today: string; sites?: string[]; no_data_yet?: true; can_annotate?: true; can_publish?: true }

export interface Adapter {
  config(): Promise<Config>;
  /** Everything on the first screen in ONE request (each request costs Worker + DO budget on CF Free). */
  overview(q: Query): Promise<Overview>;
  /** One list (a tab, "Show all", a channel's parts), optionally searched (substring, case-insensitive). */
  list(q: Query, dim: Dim, opts: { limit: number; search?: string; channel?: string }): Promise<ListPage>;
  /** one agent's pages (dim agent_page with agent) */
  agentPages?(q: Query, agent: string, limit: number): Promise<{ rows: AgentPage[]; total: number }>;
  realtime(): Promise<Realtime>;
  /** checks a key with the API and keeps it if it works (the key form of a private dashboard) */
  signIn?(key: string): Promise<boolean>;
  /** annotations: create (id null), update (edit) or delete (edit null); the kept copy of view q is patched to match */
  annotate?(q: Query, id: number | null, edit: NoteEdit | null): Promise<Note | null>;
}
