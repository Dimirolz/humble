// Storage inside one site's Durable Object (SQLite-backed). The DO is the single writer, so the CAS of
// the manifest is trivially won; the code keeps the Storage contract so the shared Engine runs unchanged.
//
// Tables (all in the DO's own SQLite):
//   wal     the raw log as group-commit rows: one row holds a run of events (ids first .. first+n-1);
//           a flush appends to the open row (UPDATE = 1 row written) instead of inserting one row per
//           event, so rows written per day are bounded by flushes, not by traffic. A row is closed at
//           WAL_ROW_EVENTS events; l0 deletes rows it has fully consumed.
//   m_state the manifest state (version, body JSON), m_days one row per (site, day).
//   obj     variant B only: segment objects as 1 MB chunk rows (no R2).
//   salts   the daily visitor-id salt of this site.
// Variant A keeps segment objects in R2 (`r2` option); reads of R2 objects then never touch the DO.
import type { Storage, LogRecord, State, DayRow, Versioned, LogPos } from "../../core/interfaces.ts";

/** The part of the DO SQL API used here (ctx.storage.sql in workerd; node:sqlite in tests). */
export interface SqlCursor {
  toArray(): any[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}
export interface Sql {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

export interface DoMeter {
  rows_read: number;
  rows_written: number;
  fxc_hits: number; // block cache: hits from SQLite
  fxc_mem_hits: number; // ... from memory
  fxc_misses: number;
  fxc_puts: number; // entries stored (rows written: one per 1.9 MB)
  fxc_skipped: number; // not stored: the day's write budget was used up
  fxc_evicted: number; // entries deleted (their segments died, or the size cap)
  queries: number;
  r2_a: number; // R2 class A (put, list)
  r2_b: number; // R2 class B (get)
  obj_bytes_written: number;
}

export const newMeter = (): DoMeter => ({ rows_read: 0, rows_written: 0, fxc_hits: 0, fxc_mem_hits: 0, fxc_misses: 0, fxc_puts: 0, fxc_skipped: 0, fxc_evicted: 0, queries: 0, r2_a: 0, r2_b: 0, obj_bytes_written: 0 });

export interface DoStorageOptions {
  r2?: R2Bucket; // variant A: objects in R2; absent: variant B, objects in the obj table
  chunk: number; // obj chunk size (variant B)
  walRowEvents: number; // close the open WAL row after this many events
  walRowBytes: number; // ... or this many bytes
  transaction<T>(fn: () => T): T; // ctx.storage.transactionSync
}

export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS wal (id INTEGER PRIMARY KEY, first INTEGER NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS m_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, body TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS m_days (site TEXT NOT NULL, day INTEGER NOT NULL, ver INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (site, day)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS obj (key TEXT NOT NULL, idx INTEGER NOT NULL, t INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, idx)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID",
  // filter-set blocks of sealed days: computed once, read by every later view. Keyed by
  // the day, then k|filters; segs = the day's segment keys the block was computed from (a hit needs the
  // same keys). Blocks over 1.9 MB are split into idx rows (a DO SQLite value is at most 2 MB).
  "CREATE TABLE IF NOT EXISTS fxc (day INTEGER NOT NULL, key TEXT NOT NULL, idx INTEGER NOT NULL, segs TEXT NOT NULL, t INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (day, key, idx)) WITHOUT ROWID",
  // v0.5 side tables, written with the group commit, never per event:
  // bot hits the Worker dropped, per 15-minute slot (UTC) and reason; the Worker batches them per isolate
  "CREATE TABLE IF NOT EXISTS drops (slot INTEGER NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (slot, reason)) WITHOUT ROWID",
  // the last title seen per stored path (N7); v orders the changes (the newest v is the titles version in etags)
  "CREATE TABLE IF NOT EXISTS titles (path TEXT PRIMARY KEY, title TEXT NOT NULL, v INTEGER NOT NULL) WITHOUT ROWID",
  // the newest v in one row read (an install from before this index gets it on its next wake)
  "CREATE INDEX IF NOT EXISTS titles_v ON titles (v)",
  // v0.6 AI agents (src/core/traffic.ts): agent hits never enter the event log. Per 15-minute slot
  // (UTC), agent id, kind (0 pageview: key = stored path; 1 custom event: key = event name) -> hits
  "CREATE TABLE IF NOT EXISTS agents (slot INTEGER NOT NULL, agent TEXT NOT NULL, kind INTEGER NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (slot, agent, kind, key)) WITHOUT ROWID",
  // distinct agent visitors per UTC day (h = the same daily-salted hash as a human visitor id, cut to 64 bits;
  // the salt is deleted after its day), with the slot of the first hit: visitors in a range = rows in its slots
  "CREATE TABLE IF NOT EXISTS agent_v (day INTEGER NOT NULL, agent TEXT NOT NULL, h TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (day, agent, h)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS agent_v_slot ON agent_v (slot)",
];

/** drop counters are kept per 15-minute slot, so any zone's local day (also :30 and :45 zones) sums exactly */
export const DROP_SLOT_US = 900_000_000;
/** drop counters older than this are deleted by the daily sweep */
export const DROP_KEEP_DAYS = 400;

const FXC_CHUNK = 1_900_000;

const u8 = (x: any): Uint8Array => (x instanceof Uint8Array ? x : new Uint8Array(x as ArrayBuffer));

/** WAL row payload: per event u32 length, i32 UTC day, then the core's event bytes. */
export function encodeRecs(recs: LogRecord[]): Uint8Array {
  let len = 0;
  for (const r of recs) len += 8 + r.data.length;
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  let o = 0;
  for (const r of recs) {
    dv.setUint32(o, r.data.length, true);
    dv.setInt32(o + 4, r.day, true);
    out.set(r.data, o + 8);
    o += 8 + r.data.length;
  }
  return out;
}

export function decodeRecs(site: string, first: number, b: Uint8Array): LogRecord[] {
  const out: LogRecord[] = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let o = 0, id = first; o < b.length; id++) {
    const n = dv.getUint32(o, true);
    const day = dv.getInt32(o + 4, true);
    out.push({ site, day, data: b.subarray(o + 8, o + 8 + n), id });
    o += 8 + n;
  }
  return out;
}

export class DoStorage implements Storage {
  meter: DoMeter = newMeter();
  readonly sql: Sql;
  readonly site: string;
  readonly o: DoStorageOptions;
  /** test hook: called at named points; throwing there simulates a crash of the DO */
  hook: ((point: string) => void) | null = null;
  // WAL head, loaded on wake (2 rows read) and then kept in memory
  // (SQLite's || would turn the blob into TEXT, so the open row's bytes are kept here and rewritten whole)
  private head: { lastId: number; row: number; rowN: number; rowData: Uint8Array } | null = null;

  constructor(sql: Sql, site: string, o: DoStorageOptions) {
    this.sql = sql;
    this.site = site;
    this.o = o;
  }

  private q(query: string, ...b: unknown[]): any[] {
    const c = this.sql.exec(query, ...b);
    const rows = c.toArray();
    this.meter.rows_read += c.rowsRead;
    this.meter.rows_written += c.rowsWritten;
    this.meter.queries++;
    return rows;
  }

  init() {
    for (const s of SCHEMA) this.q(s);
  }

  /** Forget everything cached in memory (what a hibernation or restart of the DO does). */
  dropCache() {
    this.head = null;
    this.fxMem.clear();
    this.fxMemSize = 0;
    this.fxcBudget = null;
  }

  private loadHead() {
    if (this.head) return this.head;
    const r = this.q("SELECT id, first, n, data FROM wal ORDER BY id DESC LIMIT 1");
    const st = this.q("SELECT body FROM m_state WHERE id = 1");
    const logPos = st.length ? ((JSON.parse(st[0].body).logPos as number) ?? 0) : 0;
    // ids never restart: a trimmed-empty WAL continues after the state's log position
    const lastId = Math.max(r.length ? r[0].first + r[0].n - 1 : 0, logPos);
    this.head = r.length ? { lastId, row: r[0].id, rowN: r[0].n, rowData: u8(r[0].data) } : { lastId, row: 0, rowN: 0, rowData: new Uint8Array(0) };
    return this.head;
  }

  /** The newest durable event id (for logPending and the tail). */
  lastId(): number {
    return this.loadHead().lastId;
  }

  // ------------------------------------------------------------ raw log (group-commit rows)

  /**
   * One group commit: appends the batch to the open WAL row (1 row written) or opens a new row. Called
   * by the GroupCommit flusher, never per event. Returns the ids given to the records.
   */
  flushBatch(recs: LogRecord[]): number {
    if (!recs.length) return 0;
    const h = this.loadHead();
    const data = encodeRecs(recs);
    this.hit("flush-before");
    if (h.row && h.rowN + recs.length <= this.o.walRowEvents && h.rowData.length + data.length <= this.o.walRowBytes) {
      const all = concat([h.rowData, data]);
      this.q("UPDATE wal SET n = ?, data = ? WHERE id = ?", h.rowN + recs.length, all, h.row);
      h.rowN += recs.length;
      h.rowData = all;
    } else {
      const r = this.q("INSERT INTO wal (first, n, data) VALUES (?, ?, ?) RETURNING id", h.lastId + 1, recs.length, data);
      h.row = r[0].id;
      h.rowN = recs.length;
      h.rowData = data;
    }
    h.lastId += recs.length;
    this.hit("flush-after");
    return recs.length;
  }

  /** Direct append (Storage contract; the DO's ingest goes through GroupCommit instead). */
  async appendEvents(recs: LogRecord[]) {
    this.flushBatch(recs);
  }

  private walRows(after: number): { id: number; first: number; n: number; data: Uint8Array }[] {
    // the WAL holds only rows not yet fully compacted: a handful, so the scan is cheap
    return this.q("SELECT id, first, n, data FROM wal WHERE first + n - 1 > ? ORDER BY id", after).map((r) => ({ ...r, data: u8(r.data) }));
  }

  async readLog(since: LogPos, limit: number) {
    const s = (since as number) ?? 0;
    const recs: LogRecord[] = [];
    let pos = s;
    for (const r of this.walRows(s)) {
      for (const rec of decodeRecs(this.site, r.first, r.data)) {
        if (rec.id! <= s) continue;
        if (recs.length >= limit) return { recs, pos };
        recs.push(rec);
        pos = rec.id!;
      }
    }
    return { recs, pos };
  }

  async logPending(since: LogPos) {
    return Math.max(0, this.lastId() - ((since as number) ?? 0));
  }

  async trimLog(upTo: LogPos) {
    const u = (upTo as number) ?? 0;
    const h = this.loadHead();
    this.q("DELETE FROM wal WHERE first + n - 1 <= ?", u);
    if (h.row && h.lastId <= u) {
      // the open row was consumed whole: the next flush opens a new one
      h.row = 0;
      h.rowN = 0;
      h.rowData = new Uint8Array(0);
    }
  }

  // ------------------------------------------------------------ segment objects

  async putObject(key: string, bytes: Uint8Array) {
    if (this.o.r2) {
      this.meter.r2_a++;
      await this.o.r2.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream", cacheControl: "public, max-age=31536000, immutable" } });
      return;
    }
    const t = Date.now();
    const C = this.o.chunk;
    this.o.transaction(() => {
      for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += C, idx++) {
        this.q("INSERT OR REPLACE INTO obj (key, idx, t, data) VALUES (?, ?, ?, ?)", key, idx, t, bytes.subarray(i, i + C));
      }
    });
    this.meter.obj_bytes_written += bytes.length;
  }

  async getObject(key: string, ranges?: [number, number][]) {
    if (this.o.r2) {
      const r2 = this.o.r2;
      if (!ranges) {
        this.meter.r2_b++;
        const o = await r2.get(key);
        return o ? [new Uint8Array(await o.arrayBuffer())] : null;
      }
      const out = await Promise.all(ranges.map(async ([offset, length]) => {
        if (length === 0) return new Uint8Array(0);
        this.meter.r2_b++;
        const o = await r2.get(key, { range: { offset, length } });
        return o ? new Uint8Array(await o.arrayBuffer()) : null;
      }));
      return out.some((x) => x === null) ? null : (out as Uint8Array[]);
    }
    return this.chunked(key, ranges);
  }

  /** Variant B read: rows read = chunks touched (substr keeps the copy to the range). */
  private chunked(key: string, ranges?: [number, number][]): Uint8Array[] | null {
    const C = this.o.chunk;
    if (!ranges) {
      const rows = this.q("SELECT data FROM obj WHERE key = ? ORDER BY idx", key);
      if (!rows.length) return null;
      return [concat(rows.map((r) => u8(r.data)))];
    }
    const out = ranges.map(([, len]) => new Uint8Array(len));
    for (let ri = 0; ri < ranges.length; ri++) {
      const [off, len] = ranges[ri];
      for (let p = off; p < off + len; ) {
        const idx = Math.floor(p / C);
        const e = Math.min(off + len, (idx + 1) * C);
        const r = this.q("SELECT substr(data, ?, ?) AS d FROM obj WHERE key = ? AND idx = ?", p - idx * C + 1, e - p, key, idx);
        if (!r.length) return null;
        const d = u8(r[0].d);
        if (d.length !== e - p) return null;
        out[ri].set(d, p - off);
        p = e;
      }
    }
    return out;
  }

  async deleteObjects(keys: string[]) {
    if (!keys.length) return;
    if (this.o.r2) {
      for (let i = 0; i < keys.length; i += 1000) await this.o.r2.delete(keys.slice(i, i + 1000)); // deletes are free
      return;
    }
    this.o.transaction(() => {
      for (const k of keys) this.q("DELETE FROM obj WHERE key = ?", k);
    });
  }

  async listObjects(prefix: string) {
    if (this.o.r2) {
      const out: { key: string; uploadedMs: number }[] = [];
      let cursor: string | undefined;
      do {
        this.meter.r2_a++;
        const r = await this.o.r2.list({ prefix, cursor, limit: 1000 });
        for (const o of r.objects) out.push({ key: o.key, uploadedMs: o.uploaded.getTime() });
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      return out;
    }
    return this.q("SELECT key, t FROM obj WHERE key >= ? AND key < ? AND idx = 0", prefix, prefix + "￿").map((r) => ({ key: r.key, uploadedMs: r.t }));
  }

  // ------------------------------------------------------------ manifest

  async getState(): Promise<Versioned<State> | null> {
    const r = this.q("SELECT version, body FROM m_state WHERE id = 1");
    return r.length ? { version: r[0].version, body: JSON.parse(r[0].body) } : null;
  }

  private days(site: string | null, from: number, to: number, sinceVer = 0): DayRow[] {
    const rows = site === null
      ? this.q("SELECT site, day, ver, body FROM m_days WHERE day BETWEEN ? AND ? AND ver > ?", from, to, sinceVer)
      : this.q("SELECT site, day, ver, body FROM m_days WHERE site = ? AND day BETWEEN ? AND ? AND ver > ?", site, from, to, sinceVer);
    return rows.map((r) => ({ ...JSON.parse(r.body), site: r.site, day: r.day, ver: r.ver }));
  }

  async getDays(site: string | null, from: number, to: number, sinceVer = 0) {
    return this.days(site, from, to, sinceVer);
  }

  async getDay(site: string, day: number) {
    return this.days(site, day, day)[0] ?? null;
  }

  /** Synchronous, so it is one consistent snapshot (no other request runs in between). */
  async snapshot(site: string, from: number, to: number, sinceVer = 0, afterId = 0) {
    const r = this.q("SELECT version, body FROM m_state WHERE id = 1");
    const state: Versioned<State> | null = r.length ? { version: r[0].version, body: JSON.parse(r[0].body) } : null;
    const rows = this.days(site, from, to, sinceVer);
    const s = Math.max((state?.body.logPos as number) ?? 0, afterId);
    const tail: LogRecord[] = [];
    if (site === this.site) for (const w of this.walRows(s)) for (const rec of decodeRecs(this.site, w.first, w.data)) if (rec.id! > s) tail.push(rec);
    return { state, rows, tail };
  }

  async commit(expected: number, state: State, days: DayRow[]) {
    this.hit("commit-before");
    const ok = this.o.transaction(() => {
      const cur = this.q("SELECT version FROM m_state WHERE id = 1");
      if ((cur[0]?.version ?? 0) !== expected) return false;
      const b = JSON.stringify(state);
      if (expected === 0) this.q("INSERT INTO m_state (id, version, body) VALUES (1, 1, ?)", b);
      else this.q("UPDATE m_state SET version = ?, body = ? WHERE id = 1", expected + 1, b);
      for (const d of days) {
        const { site, day, ver: _v, ...rest } = d;
        this.q("INSERT INTO m_days (site, day, ver, body) VALUES (?, ?, ?, ?) ON CONFLICT (site, day) DO UPDATE SET ver = excluded.ver, body = excluded.body", site, day, expected + 1, JSON.stringify(rest));
        if (site === this.site) this.fxcEvict(day, new Set(d.segs.map((g) => g.k)));
      }
      return true;
    });
    this.hit("commit-after");
    return ok;
  }

  // ------------------------------------------------------------ block cache (fxc)

  /** in-memory blocks (sealed and open), LRU by bytes; dropped on hibernation like every other cache */
  private fxMem = new Map<string, Uint8Array>();
  private fxMemSize = 0;
  fxMemMax = 16 << 20;
  /** SQLite entries stored per UTC day at most (each = 1+ rows written, and 1+ more when evicted) */
  fxcPerDay = 2000;
  /** entries and bytes kept at most (the daily sweep drops the oldest beyond either) */
  fxcMax = 20_000;
  fxcMaxBytes = 200 << 20;
  /** off: blocks are cached in memory only (measurements) */
  fxcOn = true;
  private fxcBudget: { day: number; n: number; dirty: boolean } | null = null;

  private fxMemPut(k: string, b: Uint8Array) {
    if (this.fxMem.has(k) || b.length > this.fxMemMax / 4) return;
    this.fxMem.set(k, b);
    this.fxMemSize += b.length;
    for (const [old, v] of this.fxMem) {
      if (this.fxMemSize <= this.fxMemMax) break;
      this.fxMem.delete(old);
      this.fxMemSize -= v.length;
    }
  }

  /** BlockCache.get (src/core/fx.ts) */
  fxcGet(day: number, key: string, segs: string, sealed: boolean): Uint8Array | null {
    const mk = `${day}|${key}|${segs}`;
    const m = this.fxMem.get(mk);
    if (m) {
      this.fxMem.delete(mk);
      this.fxMem.set(mk, m);
      this.meter.fxc_mem_hits++;
      return m;
    }
    if (sealed && this.fxcOn) {
      const rows = this.q("SELECT segs, data FROM fxc WHERE day = ? AND key = ? ORDER BY idx", day, key);
      if (rows.length && rows[0].segs === segs) {
        const b = rows.length === 1 ? u8(rows[0].data).slice() : concat(rows.map((r) => u8(r.data)));
        this.meter.fxc_hits++;
        this.fxMemPut(mk, b);
        return b;
      }
    }
    this.meter.fxc_misses++;
    return null;
  }

  /** BlockCache.put: memory always; SQLite for sealed days within the day's write budget */
  fxcPut(day: number, key: string, segs: string, sealed: boolean, b: Uint8Array) {
    this.fxMemPut(`${day}|${key}|${segs}`, b);
    if (!sealed || !this.fxcOn) return;
    const today = Math.floor(Date.now() / 86_400_000);
    if (!this.fxcBudget || this.fxcBudget.day !== today) {
      const v = this.getMeta("fxc_budget")?.split(":").map(Number);
      this.fxcBudget = { day: today, n: v && v[0] === today ? v[1] : 0, dirty: false };
    }
    const n = Math.max(1, Math.ceil(b.length / FXC_CHUNK));
    if (this.fxcBudget.n + n > this.fxcPerDay) {
      this.meter.fxc_skipped++;
      return;
    }
    this.fxcBudget.n += n;
    this.fxcBudget.dirty = true;
    const t = Date.now();
    this.o.transaction(() => {
      this.q("DELETE FROM fxc WHERE day = ? AND key = ?", day, key); // an entry of older segments (rare: a miss on a live key)
      for (let i = 0; i < n; i++) this.q("INSERT INTO fxc (day, key, idx, segs, t, data) VALUES (?, ?, ?, ?, ?, ?)", day, key, i, segs, t, b.subarray(i * FXC_CHUNK, (i + 1) * FXC_CHUNK));
    });
    this.meter.fxc_puts++;
  }

  /** after a request that stored blocks: the day's budget counter (one row written per request) */
  fxcFlush() {
    if (this.fxcBudget?.dirty) {
      this.setMeta("fxc_budget", `${this.fxcBudget.day}:${this.fxcBudget.n}`);
      this.fxcBudget.dirty = false;
    }
  }

  /** entries of the day whose segments are not all live any more */
  private fxcEvict(day: number, live: Set<string>) {
    const rows = this.q("SELECT key, segs FROM fxc WHERE day = ? AND idx = 0", day);
    for (const r of rows) {
      if ((r.segs as string).split(",").every((k) => live.has(k))) continue;
      this.q("DELETE FROM fxc WHERE day = ? AND key = ?", day, r.key);
      this.meter.fxc_evicted++;
    }
  }

  /** daily sweep (Engine.maintenance): orphans (days gone, or a missed eviction) and the size cap */
  async maintain(rows: DayRow[]) {
    const live = new Map<number, Set<string>>();
    for (const r of rows) if (r.site === this.site) live.set(r.day, new Set(r.segs.map((g) => g.k)));
    const all = this.q("SELECT day, key, segs, t, (SELECT sum(length(data)) FROM fxc f2 WHERE f2.day = fxc.day AND f2.key = fxc.key) AS b FROM fxc WHERE idx = 0");
    const keep: { day: number; key: string; t: number; b: number }[] = [];
    for (const r of all) {
      const l = live.get(r.day);
      if (l && (r.segs as string).split(",").every((k) => l.has(k))) keep.push(r);
      else {
        this.q("DELETE FROM fxc WHERE day = ? AND key = ?", r.day, r.key);
        this.meter.fxc_evicted++;
      }
    }
    let bytes = keep.reduce((a, r) => a + r.b, 0);
    keep.sort((a, b) => a.t - b.t);
    for (let i = 0, n = keep.length; i < keep.length && (n > this.fxcMax || bytes > this.fxcMaxBytes); i++, n--) {
      this.q("DELETE FROM fxc WHERE day = ? AND key = ?", keep[i].day, keep[i].key);
      this.meter.fxc_evicted++;
      bytes -= keep[i].b;
    }
    this.sweepDrops(DROP_KEEP_DAYS * 96);
    this.sweepAgents(DROP_KEEP_DAYS * 96);
  }

  /** test/measurement: entries and bytes of the block cache */
  fxcSize(): { entries: number; rows: number; bytes: number } {
    const r = this.q("SELECT count(DISTINCT day || '|' || key) AS e, count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM fxc")[0];
    return { entries: r.e, rows: r.n, bytes: r.b };
  }

  // ------------------------------------------------------------ side tables (titles, bot drops)

  /** the newest titles version, 0 when no title is stored (one row read) */
  titlesVer(): number {
    return this.q("SELECT max(v) AS v FROM titles")[0]?.v ?? 0;
  }
  /** the stored title of one path, or null (at most one row read) */
  titleOf(path: string): string | null {
    return this.q("SELECT title FROM titles WHERE path = ?", path)[0]?.title ?? null;
  }
  /** drop counters of slots >= from (one read per wake) */
  /** the newest `slots` slots' counters (relative to the newest stored slot, not the clock: test clocks replay old days) */
  loadDrops(slots: number): { from: number; m: Map<string, number> } {
    const m = new Map<string, number>();
    const from = (this.q("SELECT max(slot) AS s FROM drops")[0]?.s ?? 0) - slots;
    for (const r of this.q("SELECT slot, reason, n FROM drops WHERE slot >= ?", from)) m.set(r.slot + "|" + r.reason, r.n);
    return { from, m };
  }
  /** counters by reason in slots [a, b) (older than the in-memory window) */
  sumDrops(a: number, b: number): { reason: string; n: number }[] {
    return this.q("SELECT reason, sum(n) AS n FROM drops WHERE slot >= ? AND slot < ? GROUP BY reason", a, b) as any;
  }
  /** the pending side rows: 1 row written per changed title and per (slot, reason) */
  writeSide(titles: [string, string, number][], drops: Map<string, number>) {
    for (const [p, t, v] of titles) this.q("INSERT INTO titles (path, title, v) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET title = excluded.title, v = excluded.v", p, t, v);
    for (const [k, n] of drops) {
      const i = k.indexOf("|");
      this.q("INSERT INTO drops (slot, reason, n) VALUES (?, ?, ?) ON CONFLICT (slot, reason) DO UPDATE SET n = n + excluded.n", +k.slice(0, i), k.slice(i + 1), n);
    }
  }
  /** agent rows: one upsert per (slot, agent, kind, key) and one insert per new (day, agent, visitor) */
  writeAgents(hits: Map<string, number>, seen: [number, string, string, number][]) {
    for (const [k, n] of hits) {
      const [slot, agent, kind, key] = k.split("\u0000");
      this.q("INSERT INTO agents (slot, agent, kind, key, n) VALUES (?, ?, ?, ?, ?) ON CONFLICT (slot, agent, kind, key) DO UPDATE SET n = n + excluded.n", +slot, agent, +kind, key, n);
    }
    for (const [day, agent, h, slot] of seen) this.q("INSERT OR IGNORE INTO agent_v (day, agent, h, slot) VALUES (?, ?, ?, ?)", day, agent, h, slot);
  }
  /** is this (day, agent, visitor) stored already */
  agentSeen(day: number, agent: string, h: string): boolean {
    return this.q("SELECT 1 AS x FROM agent_v WHERE day = ? AND agent = ? AND h = ?", day, agent, h).length > 0;
  }
  /** hits per agent and kind in slots [a, b), optionally of one stored path (pageviews) */
  agentHits(a: number, b: number, path: string | null): { agent: string; kind: number; n: number }[] {
    return (path === null
      ? this.q("SELECT agent, kind, sum(n) AS n FROM agents WHERE slot >= ? AND slot < ? GROUP BY agent, kind", a, b)
      : this.q("SELECT agent, kind, sum(n) AS n FROM agents WHERE slot >= ? AND slot < ? AND kind = 0 AND key = ? GROUP BY agent, kind", a, b, path)) as any;
  }
  /** distinct visitors per agent in slots [a, b) (counted per UTC day, in the slot of their first hit) */
  agentVisitors(a: number, b: number): { agent: string; v: number }[] {
    return this.q("SELECT agent, count(*) AS v FROM agent_v WHERE slot >= ? AND slot < ? GROUP BY agent", a, b) as any;
  }
  /** keys (paths or event names) by hits in slots [a, b), of one agent or all */
  agentKeys(a: number, b: number, kind: number, agent: string | null, path: string | null): { key: string; n: number; agents: number }[] {
    const w = (agent === null ? "" : " AND agent = ?") + (path === null ? "" : " AND key = ?");
    const args = [a, b, kind, ...(agent === null ? [] : [agent]), ...(path === null ? [] : [path])];
    return this.q(`SELECT key, sum(n) AS n, count(DISTINCT agent) AS agents FROM agents WHERE slot >= ? AND slot < ? AND kind = ?${w} GROUP BY key`, ...args) as any;
  }
  /** keeps the newest `slots` slots of agent rows (relative to the newest stored slot, like drops) */
  sweepAgents(slots: number) {
    this.q("DELETE FROM agents WHERE slot < (SELECT max(slot) FROM agents) - ?", slots);
    this.q("DELETE FROM agent_v WHERE slot < (SELECT max(slot) FROM agent_v) - ?", slots);
  }
  /** keeps the newest `slots` slots (relative to the newest stored slot) */
  sweepDrops(slots: number) {
    this.q("DELETE FROM drops WHERE slot < (SELECT max(slot) FROM drops) - ?", slots);
  }

  // ------------------------------------------------------------ salts and meta

  async getSalt(day: number, create: boolean) {
    let r = this.q("SELECT salt FROM salts WHERE day = ?", day);
    if (!r.length && create) {
      const s = crypto.getRandomValues(new Uint8Array(16));
      this.q("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", day, s);
      r = this.q("SELECT salt FROM salts WHERE day = ?", day);
    }
    return r.length ? u8(r[0].salt) : null;
  }

  async dropSaltsBefore(day: number) {
    this.q("DELETE FROM salts WHERE day < ?", day);
  }

  getMeta(k: string): string | null {
    return this.q("SELECT v FROM meta WHERE k = ?", k)[0]?.v ?? null;
  }
  setMeta(k: string, v: string | null) {
    if (v === null) this.q("DELETE FROM meta WHERE k = ?", k);
    else this.q("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  // ------------------------------------------------------------ migration from a v0.2 D1 database

  /** Import helpers: raw rows, idempotent (used only while the DO is in migration mode). */
  importState(version: number, body: State) {
    this.q("INSERT INTO m_state (id, version, body) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, body = excluded.body", version, JSON.stringify(body));
    this.head = null;
  }
  importDay(d: DayRow, ver: number) {
    const { site, day, ver: _v, ...rest } = d;
    this.q("INSERT INTO m_days (site, day, ver, body) VALUES (?, ?, ?, ?) ON CONFLICT (site, day) DO UPDATE SET ver = excluded.ver, body = excluded.body", site, day, ver, JSON.stringify(rest));
  }
  importSalt(day: number, salt: Uint8Array) {
    this.q("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", day, salt);
  }
  hasObject(key: string): boolean {
    return this.q("SELECT 1 AS x FROM obj WHERE key = ? AND idx = 0", key).length > 0;
  }

  private hit(p: string) {
    if (this.hook) this.hook(p);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
