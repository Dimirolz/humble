// The core's host interfaces. A deploy target implements Storage (and maybe Clock); everything
// else (ingest, compaction, queries, HTTP handlers) is shared.

/** An opaque, JSON-serializable position in the raw log (a row id, a map of per-day table ids, a byte offset). */
export type LogPos = unknown;

export interface LogRecord {
  site: string;
  day: number; // UTC day of the event
  data: Uint8Array; // the core's event encoding (go-columnar-v3 log record layout)
}

export interface DayEntry {
  blob: string; // key of the immutable day blob
  size: number;
  offs: number[]; // column directory (ncols+1 offsets), so readers fetch columns without a round trip
  rollup: string; // key of the immutable rollup blob
  rsize: number;
  roffs: number[]; // rollup section directory: slot tables, then one section per dimension table
  n: number; // events
  visitors: number;
  sessions: number;
}

export interface Manifest {
  v: 1;
  logPos: LogPos;
  sites: Record<string, { days: Record<string, DayEntry> }>;
}

export interface Versioned<T> {
  version: number;
  body: T;
}

export interface Storage {
  appendEvents(recs: LogRecord[]): Promise<void>;
  /** Records after `since`, oldest first, at most `limit`; `pos` is the position after the last one. */
  readLog(since: LogPos, limit: number): Promise<{ recs: LogRecord[]; pos: LogPos }>;
  /** Drops records up to and including `upTo` (they are in blobs now). `now` lets a target keep the current day's table. */
  trimLog(upTo: LogPos, nowUs: number): Promise<void>;
  putBlob(key: string, bytes: Uint8Array): Promise<void>;
  /** Whole blob, or one byte array per [offset, length] range. Null if absent. */
  getBlob(key: string, ranges?: [number, number][]): Promise<Uint8Array[] | null>;
  deleteBlobs(keys: string[]): Promise<void>;
  getManifest(): Promise<Versioned<Manifest> | null>;
  /** Atomic compare-and-swap of the manifest; false if someone else moved it first. */
  casManifest(expected: number, body: Manifest): Promise<boolean>;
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
  compactBatch: number; // max raw events per compaction run
  lazyCompactEvery: number; // 0: off; N: an ingest triggers compaction with probability 1/N
  compactOnQuery: boolean; // compact pending events before answering the dashboard
  saltGraceDays: number; // keep a day's salt this many days after it (late events)
  testMode: boolean; // honour X-Test-* headers (clock, IP, geo) and the bulk endpoint
}

export const DAY_US = 86_400_000_000;
