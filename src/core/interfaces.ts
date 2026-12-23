// The core's host interfaces. A deploy target implements Storage (and maybe Clock); everything
// else (ingest, compaction, queries, HTTP handlers) is shared.
//
// v0.2 storage model (LSM): the raw log (D1) turns into immutable HBD2 segment objects (R2), keyed by
// content hash. The manifest is one small state row (log position, version, days with pending work)
// plus one row per (site, day) listing that day's segments with their chunk directories. Every commit is
// an atomic compare-and-swap on the state version that also writes the touched day rows.

/** An opaque, JSON-serializable position in the raw log (a row id, a map of per-day table ids, a byte offset). */
export type LogPos = unknown;

export interface LogRecord {
  site: string;
  day: number; // UTC day of the event
  data: Uint8Array; // the core's event encoding (go-columnar-v3 log record layout)
  id?: number; // log row id where the target has one (lets readers fetch only newer tail records)
}

/** One immutable segment object: a slice of one (site, UTC day), see core/hbcore/src/seg.rs. */
export interface Seg {
  k: string; // object key: site/day/content-hash
  len: number; // object bytes
  offs: number[]; // physical chunk offsets (NCH+1), so readers fetch chunks without a round trip
  level: number; // 0 from the log, +1 per merge
  lo: number; // visitor range [lo, hi) over the first 4 id bytes
  hi: number;
  tmin: number;
  tmax: number;
  n: number; // events
  visitors: number;
  sessions: number;
  sealed: boolean; // a visitor shard of a closed day, with rollups
  seq: number; // log order of the segment's first event (merges keep log order on ties)
  rollupOnly?: boolean; // the day rollup: summed rollups of a closed day's sealed shards, no columns
}

/** v0.1 day entry (HBD1 blob + HBR2 rollup in D1 `blobs`), only during the one-shot migration. */
export interface LegacyDayEntry {
  blob: string;
  size: number;
  offs: number[];
  rollup: string;
  rsize: number;
  roffs: number[];
  n: number;
  visitors: number;
  sessions: number;
}

export interface DayRow {
  site: string;
  day: number;
  segs: Seg[];
  legacy?: LegacyDayEntry;
  ver?: number; // state version of the commit that last wrote this row (set by storage; clients diff on it)
}

export interface State {
  v: 2;
  logPos: LogPos;
  seq: number; // next segment seq
  lastPartUs: number; // when the last L0 part was cut (T trigger)
  drainedUs: number; // every event ingested before this instant is in a segment
  work: string[]; // "site\u0000day" of days that may need merging or sealing
  trash?: [string, number][]; // replaced object keys and when: deleted after TRASH_GRACE_US (readers of an older manifest still fetch them)
  lastGcUs?: number;
}

export interface Versioned<T> {
  version: number;
  body: T;
}

export interface Storage {
  appendEvents(recs: LogRecord[]): Promise<void>;
  /** Records after `since`, oldest first, at most `limit`; `pos` is the position after the last one. */
  readLog(since: LogPos, limit: number): Promise<{ recs: LogRecord[]; pos: LogPos }>;
  /** About how many records follow `since` (O(1): ids, not a count). */
  logPending(since: LogPos): Promise<number>;
  /** Drops records up to and including `upTo` (they are in segments now). `now` lets a target keep the current day's table. */
  trimLog(upTo: LogPos, nowUs: number): Promise<void>;

  putObject(key: string, bytes: Uint8Array): Promise<void>;
  /** Whole object, or one byte array per [offset, length] range. Null if absent. */
  getObject(key: string, ranges?: [number, number][]): Promise<Uint8Array[] | null>;
  deleteObjects(keys: string[]): Promise<void>;
  /** Keys under a prefix with their upload time (garbage collection of unreferenced objects). */
  listObjects(prefix: string): Promise<{ key: string; uploadedMs: number }[]>;

  getState(): Promise<Versioned<State> | null>;
  /** Day rows of one site in [from, to] (UTC days); site null: all sites. sinceVer: only rows written after that state version. */
  getDays(site: string | null, from: number, to: number, sinceVer?: number): Promise<DayRow[]>;
  getDay(site: string, day: number): Promise<DayRow | null>;
  /**
   * What a reader needs, from one consistent snapshot: the state, the site's day rows in [from, to]
   * (written after sinceVer) and the site's log records after the state's log position. A commit
   * between separate reads could otherwise count a part's events twice (rows new, tail old) or drop them.
   */
  snapshot(site: string, from: number, to: number, sinceVer?: number, afterId?: number): Promise<{ state: Versioned<State> | null; rows: DayRow[]; tail: LogRecord[] }>;
  /** Atomic: state version expected -> expected+1 with this body, and the day rows written, or nothing. */
  commit(expected: number, state: State, days: DayRow[]): Promise<boolean>;

  /** v0.1 manifest and blobs (D1), for the one-shot migration; null when there is none. */
  legacyManifest?(): Promise<{ logPos: LogPos; sites: Record<string, { days: Record<string, LegacyDayEntry> }> } | null>;
  getLegacyBlob?(key: string): Promise<Uint8Array | null>;
  deleteLegacyBlobs?(keys: string[]): Promise<void>;

  /**
   * Filter-set blocks computed where the objects live (DO mode: inside the site's object), instead of
   * pulling the columns to the caller (src/core/fx.ts). null = a segment is gone.
   */
  /** daily housekeeping of host-side caches (the DO's block cache), given every day row */
  maintain?(rows: DayRow[]): Promise<void>;
  fxCompute?(site: string, items: import("./fx.ts").FxItem[]): Promise<Uint8Array[] | null>;
  fxServe?(site: string, items: import("./fx.ts").FxWireItem[]): Promise<Uint8Array[] | null>;

  /** The salt of a UTC day, created on first use. Null if absent and !create. */
  getSalt(day: number, create: boolean): Promise<Uint8Array | null>;
  dropSaltsBefore(day: number): Promise<void>;
}

export interface Clock {
  nowUs(): number;
}

export const systemClock: Clock = { nowUs: () => Date.now() * 1000 };

export interface Config {
  sites: string[] | null; // allowlist of site ids; null accepts any
  ownerToken: string; // dashboard/API auth (DASHBOARD_TOKEN)
  tz: string; // site time zone for the dashboard's day boundaries
  publicDashboard: boolean; // read-only stats API and dashboard need no token (writes/admin still do)
  partEvents: number; // N: an L0 part is cut when this many events wait (and a run reads at most this many)
  partAgeUs: number; // T: ... or when the oldest waiting event is this old
  mergeEvents: number; // M: the most events one merge, split or seal step outputs (bounds CPU per run)
  mergeFanout: number; // merge a run of small segments of an open day once there are this many
  codec: number; // chunk codec for new segments (1 = LZ4)
  lazyCompactEvery: number; // 0: off; N: an ingest triggers one compaction step with probability 1/N
  compactOnQuery: boolean; // run one compaction step before answering /api/query
  saltGraceDays: number; // keep a day's salt this many days after it (late events)
  testMode: boolean; // honour X-Test-* headers (clock, IP, geo) and the bulk endpoint
  keepParams?: string[]; // URL hygiene: query parameters kept in the stored path (URL_PARAMS); all others dropped
}

export const DAY_US = 86_400_000_000;
export const FULL_HI = 2 ** 32;

export const defaultConfig: Config = {
  sites: null,
  ownerToken: "",
  tz: "UTC",
  publicDashboard: false,
  partEvents: 2000,
  partAgeUs: 15 * 60_000_000,
  mergeEvents: 8000,
  mergeFanout: 4,
  codec: 1,
  lazyCompactEvery: 0,
  compactOnQuery: false,
  saltGraceDays: 2,
  testMode: false,
};
