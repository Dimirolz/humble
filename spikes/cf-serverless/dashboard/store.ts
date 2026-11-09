// The browser's normalized cache (Apollo-style) over the Worker's read API:
//   entities  segment chunks, keyed "segKey|phys" (segKey = site/day/content-hash, so a key's bytes never change)
//   root      the manifest: per (site, day) the list of segments with chunk directories, plus the log tail;
//             synced by diff (rows written after the version we hold), persisted with the chunks
//             and filter-set blocks (src/core/fx.ts), keyed "segKey|fx|otherSegKeys|k|filters" (the day's
//             segments, the split slot and the filter set: the block of a sealed day never changes)
//   layers    1. persistent stored bytes in IndexedDB (survive reloads; navigator.storage.persist())
//             2. decoded chunks in memory (LZ4 inflated once by the core, LRU by bytes)
//             3. query results keyed by (query, the segment keys and tail counts of its days)
// A day that merges gets new segment keys: the old chunk entities become unreachable and are dropped at
// the next sync; queries over unchanged days keep hitting layer 3. If the browser evicts IndexedDB
// (Safari after 7 days without a visit, storage pressure), the next open is simply a full sync.
import type { ReadSource, Query } from "../src/core/engine.ts";
import { runQueries, coalesce } from "../src/core/engine.ts";
import type { Core } from "../src/core/wasm.ts";
import { OP } from "../src/core/wasm.ts";
import type { DayRow, LogRecord, Seg } from "../src/core/interfaces.ts";
import type { FxItem } from "../src/core/fx.ts";
import { unframes } from "../src/core/fx.ts";

const DAY_US = 86_400_000_000;

export interface Meter {
  bytes: number; // body bytes over the network
  requests: number;
  rangeRequests: number; // ranges fetched (one by one, or batched in POST /api/read)
  readRequests: number; // POST /api/read batches
  fxRequests: number; // POST /api/fx batches
  fxBytes: number; // filter-set block bytes over the network
  fxBlocks: number; // blocks fetched
  upBytes: number; // request bodies (POST /api/read, /api/fx)
  idbBytes: number; // stored chunk bytes read from IndexedDB
  memBytes: number; // decoded chunk bytes served from memory
  resultHits: number; // queries answered from the result cache
  syncMs: number;
}

export interface Progress {
  done: number; // bytes received
  total: number; // bytes known to be missing
  requests: number;
}

interface SiteMeta {
  site: string;
  version: number; // state version our rows are current to
  from: number; // first UTC day we hold rows for (rows after it are complete)
  rows: DayRow[];
}

// ------------------------------------------------------------------ IndexedDB (tiny promise wrapper)

class Idb {
  private db: Promise<IDBDatabase | null>;
  constructor(name: string) {
    this.db = new Promise((res) => {
      if (typeof indexedDB === "undefined") return res(null);
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("chunks");
        r.result.createObjectStore("meta");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null); // private mode etc.: memory only
      r.onblocked = () => res(null);
    });
  }
  private async tx<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
    const db = await this.db;
    if (!db) return undefined;
    return new Promise((res) => {
      const t = db.transaction(store, mode);
      const req = f(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = t.onabort = () => res(undefined);
    });
  }
  get<T>(store: string, key: string) {
    return this.tx<T>(store, "readonly", (s) => s.get(key) as IDBRequest<T>);
  }
  async getMany(store: string, keys: string[]): Promise<(Uint8Array | undefined)[]> {
    const db = await this.db;
    if (!db || !keys.length) return keys.map(() => undefined);
    return new Promise((res) => {
      const t = db.transaction(store, "readonly");
      const s = t.objectStore(store);
      const out: (Uint8Array | undefined)[] = new Array(keys.length);
      keys.forEach((k, i) => {
        const r = s.get(k);
        r.onsuccess = () => (out[i] = r.result);
      });
      t.oncomplete = () => res(out);
      t.onerror = t.onabort = () => res(keys.map(() => undefined));
    });
  }
  putMany(store: string, items: [string, unknown][]) {
    return this.tx(store, "readwrite", (s) => {
      for (const [k, v] of items) s.put(v, k);
    });
  }
  put(store: string, key: string, v: unknown) {
    return this.tx(store, "readwrite", (s) => s.put(v, key));
  }
  async keys(store: string): Promise<string[]> {
    return ((await this.tx(store, "readonly", (s) => s.getAllKeys())) ?? []) as string[];
  }
  deleteMany(store: string, keys: string[]) {
    return this.tx(store, "readwrite", (s) => {
      for (const k of keys) s.delete(k);
    });
  }
  async clear() {
    await this.tx("chunks", "readwrite", (s) => s.clear());
    await this.tx("meta", "readwrite", (s) => s.clear());
  }
}

// ------------------------------------------------------------------ the store

export class Store implements ReadSource {
  meter: Meter = { bytes: 0, requests: 0, rangeRequests: 0, readRequests: 0, fxRequests: 0, fxBytes: 0, fxBlocks: 0, upBytes: 0, idbBytes: 0, memBytes: 0, resultHits: 0, syncMs: 0 };
  progress: Progress = { done: 0, total: 0, requests: 0 };
  onProgress: ((p: Progress) => void) | null = null;
  reads = 0;
  base: string;
  token: string;
  private idb: Idb | null;
  private metas = new Map<string, SiteMeta>();
  private tails = new Map<string, LogRecord[]>();
  private tailAfter = new Map<string, number>(); // log position when our tail is empty
  private mem = new Map<string, Uint8Array>(); // decoded chunks, insertion order = LRU order
  private memSize = 0;
  private memMax: number;
  private results = new Map<string, any>();
  private core: Core | null = null;
  tailCapped = false;
  serverNow = 0;
  /** POST /api/read and /api/fx (off: one GET per range, columns scanned in the browser) */
  batch = true;
  /** a POST /api/read batch closes at this many bytes (batches run in parallel) */
  batchBytes = 8 << 20;
  /** a POST /api/fx request covers at most this many stored events (bounds the DO time per request) */
  fxEvents = 3_000_000;
  /** filter-set blocks (ReadSource.fx; only in batch mode) */
  fx?: (site: string, items: FxItem[]) => Promise<Uint8Array[]>;
  /** blocks for open days too: needs log record ids and a log position (the DO log mode) */
  get fxOpen() {
    return this.batch && this.openOk && this.openOn;
  }
  /** off: open days are merged in the browser from raw columns (measurements) */
  openOn = true;
  private openOk = false;
  persisted: boolean | null = null;

  constructor(base: string, token: string, opts: { persist?: boolean; memBytes?: number; core?: Core; batch?: boolean } = {}) {
    this.base = base;
    this.setBatch(opts.batch ?? true);
    this.token = token;
    this.idb = opts.persist === false ? null : new Idb("humble-v2");
    this.memMax = opts.memBytes ?? 64 << 20;
    this.core = opts.core ?? null;
  }

  /** batched reads and filter-set blocks on (the v0.4 path) or off (v0.3: a GET per range, browser scans) */
  setBatch(on: boolean) {
    this.batch = on;
    this.fx = on ? (site, items) => this.fxGet(site, items) : undefined;
  }

  private url(path: string): string {
    return (this.base.endsWith("/") ? this.base : this.base + "/") + path.replace(/^\//, "");
  }
  private headers(): Record<string, string> {
    return this.token ? { authorization: "Bearer " + this.token } : {};
  }

  /** Forget everything (tests: cold runs). */
  async reset() {
    this.metas.clear();
    this.tails.clear();
    this.tailAfter.clear();
    this.mem.clear();
    this.memSize = 0;
    this.results.clear();
    await this.idb?.clear();
  }

  // ---------------------------------------------------------------- root: manifest diff + tail

  /**
   * Brings the site's rows from `fromDay` on up to date: one request for the rows written since the
   * version we hold (all rows the first time, or when the range grows backwards) and the log tail.
   * Returns whether anything changed.
   */
  async sync(site: string, fromDay: number): Promise<boolean> {
    const t0 = performance.now();
    let m = this.metas.get(site);
    if (!m && this.idb) {
      const saved = await this.idb.get<SiteMeta>("meta", site);
      if (saved) this.metas.set(site, (m = saved));
    }
    const full = !m || fromDay < m.from;
    const since = full ? 0 : m!.version;
    const from = full ? Math.min(fromDay, m?.from ?? fromDay) : m!.from;
    const prevTail = this.tails.get(site);
    const after = prevTail && prevTail.length && prevTail[prevTail.length - 1].id ? prevTail[prevTail.length - 1].id! : this.tailAfter.get(site) ?? 0;
    const r = await fetch(this.url(`/api/bundle?site=${encodeURIComponent(site)}&from=${from}&since=${since}&after=${prevTail ? after : 0}`), { headers: this.headers() });
    this.meter.requests++;
    if (!r.ok) throw new Error(`bundle: ${r.status} ${await r.text()}`);
    const t = await r.text();
    this.meter.bytes += t.length;
    const j = JSON.parse(t) as { version: number; rows: DayRow[]; logPos: number | null; tail: string[]; tailIds: number[] | null; tailCapped: boolean; now: number };
    this.serverNow = j.now;
    this.tailCapped = j.tailCapped;
    this.openOk = !!j.tailIds && j.logPos !== null;
    const fresh: LogRecord[] = j.tail.map((s, i) => {
      const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      return { site, day: new DataView(b.buffer).getInt32(0, true), data: b.subarray(4), id: j.tailIds?.[i] };
    });
    // tail diff: keep what we hold past the new log position (the rest is in segments now), append the new
    let tail = fresh;
    if (j.tailIds && j.logPos !== null && prevTail && after) tail = [...prevTail.filter((x) => (x.id ?? 0) > j.logPos!), ...fresh];
    this.tails.set(site, tail);
    this.tailAfter.set(site, j.logPos ?? 0);
    const changed = full || j.rows.length > 0 || !prevTail || prevTail.length !== tail.length || fresh.length > 0;
    const byDay = new Map<number, DayRow>(full ? [] : m!.rows.map((x) => [x.day, x]));
    for (const row of j.rows) byDay.set(row.day, row);
    const next: SiteMeta = { site, version: Math.max(j.version, ...j.rows.map((x) => x.ver ?? 0)), from, rows: [...byDay.values()].sort((a, b) => a.day - b.day) };
    this.metas.set(site, next);
    if (j.rows.length || full) {
      await this.idb?.put("meta", site, next);
      await this.dropDead(site, next);
    }
    if (this.persisted === null && typeof navigator !== "undefined" && navigator.storage?.persist) {
      // best effort: Chrome grants it for engaged/bookmarked sites, Firefox asks, Safari ignores it
      this.persisted = await navigator.storage.persist().catch(() => false);
    }
    this.meter.syncMs += performance.now() - t0;
    return changed;
  }

  /** Drops chunk entities of the site whose segment no longer exists (merged away) within the synced range. */
  private async dropDead(site: string, m: SiteMeta) {
    const live = new Set(m.rows.flatMap((r) => r.segs.map((g) => g.k)));
    const pre = encodeURIComponent(site) + "/";
    // an fx key names every segment of its day: dead when any of them is
    const segsOf = (k: string) => {
      const p = k.split("|");
      return p[1] === "fx" ? [p[0], ...(p[2] ? p[2].split(",") : [])] : [p[0]];
    };
    for (const k of [...this.mem.keys()]) {
      const seg = k.slice(0, k.indexOf("|"));
      if (seg.startsWith(pre) && segsOf(k).some((g) => !live.has(g))) this.memDrop(k);
    }
    if (!this.idb) return;
    const dead = (await this.idb.keys("chunks")).filter((k) => {
      if (!k.startsWith(pre)) return false;
      const seg = k.slice(0, k.indexOf("|"));
      const day = +seg.slice(pre.length, seg.lastIndexOf("/"));
      return day >= m.from && segsOf(k).some((g) => !live.has(g));
    });
    if (dead.length) await this.idb.deleteMany("chunks", dead);
  }

  async days(site: string, from: number, _to: number) {
    const m = this.metas.get(site);
    if (!m || from < m.from) await this.sync(site, from);
    return { rows: this.metas.get(site)!.rows, logPos: this.metas.get(site)!.version };
  }
  async tail(site: string) {
    return this.tails.get(site) ?? [];
  }
  rowsOf(site: string): DayRow[] {
    return this.metas.get(site)?.rows ?? [];
  }

  // ---------------------------------------------------------------- entities: chunks

  private memGet(k: string) {
    const v = this.mem.get(k);
    if (v) {
      this.mem.delete(k);
      this.mem.set(k, v);
    }
    return v;
  }
  private memPut(k: string, v: Uint8Array) {
    if (this.mem.has(k)) return;
    this.mem.set(k, v);
    this.memSize += v.length;
    for (const [old, b] of this.mem) {
      if (this.memSize <= this.memMax) break;
      this.mem.delete(old);
      this.memSize -= b.length;
    }
  }
  private memDrop(k: string) {
    const v = this.mem.get(k);
    if (v) {
      this.mem.delete(k);
      this.memSize -= v.length;
    }
  }

  /** Stored chunks -> decoded (codec 0) chunks, in one core call; empty (absent) chunks stay empty. */
  private decode(stored: Uint8Array[]): Uint8Array[] {
    if (!this.core) return stored;
    const idx = stored.map((b, i) => (b.length ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return stored;
    const r = this.core.call(OP.inflate, {}, idx.map((i) => stored[i]));
    const out = stored.slice();
    idx.forEach((i, j) => (out[i] = r.bufs[j].slice()));
    return out;
  }

  async chunks(seg: Seg, phys: number[]): Promise<Uint8Array[]> {
    return (await this.chunksMany([{ seg, phys }]))[0];
  }

  /**
   * Chunks of many segments: memory, then one IndexedDB transaction, then the network: coalesced runs
   * in POST /api/read batches (one Worker + one DO request per batch), or one GET per run.
   */
  async chunksMany(reqs: { seg: Seg; phys: number[] }[]): Promise<Uint8Array[][]> {
    const out: (Uint8Array | undefined)[][] = reqs.map((r) => r.phys.map((p) => this.memGet(`${r.seg.k}|${p}`)));
    for (const o of out) for (const b of o) if (b) this.meter.memBytes += b.length;
    const missing = () => reqs.flatMap((r, i) => r.phys.map((p, j) => ({ i, j, p })).filter((x) => !out[i][x.j]));
    let miss = missing();
    if (miss.length && this.idb) {
      const got = await this.idb.getMany("chunks", miss.map((x) => `${reqs[x.i].seg.k}|${x.p}`));
      const dec = this.decode(got.map((b) => b ?? new Uint8Array(0)));
      miss.forEach((x, n) => {
        if (!got[n]) return;
        this.meter.idbBytes += got[n]!.length;
        out[x.i][x.j] = dec[n];
        this.memPut(`${reqs[x.i].seg.k}|${x.p}`, dec[n]);
      });
      miss = missing();
    }
    if (miss.length) {
      // coalesced runs per segment
      const runs: { i: number; seg: Seg; start: number; end: number; ids: number[] }[] = [];
      const per = new Map<number, number[]>();
      for (const x of miss) (per.get(x.i) ?? per.set(x.i, []).get(x.i)!).push(x.p);
      for (const [i, ps] of per) for (const r of coalesce(reqs[i].seg.offs, ps)) runs.push({ i, seg: reqs[i].seg, ...r });
      this.progress.total += runs.reduce((a, r) => a + r.end - r.start, 0);
      this.onProgress?.(this.progress);
      const bytes = this.batch ? await this.readBatched(runs) : await Promise.all(runs.map((r) => this.range(r.seg.k, r.start, r.end)));
      const fresh: [string, Uint8Array, number, number][] = [];
      runs.forEach((r, n) => {
        for (const p of r.ids) fresh.push([`${r.seg.k}|${p}`, bytes[n].slice(r.seg.offs[p] - r.start, r.seg.offs[p + 1] - r.start), r.i, reqs[r.i].phys.indexOf(p)]);
      });
      await this.idb?.putMany("chunks", fresh.map(([k, b]) => [k, b]));
      const dec = this.decode(fresh.map(([, b]) => b));
      fresh.forEach(([k, , i, j], n) => {
        out[i][j] = dec[n];
        this.memPut(k, dec[n]);
      });
    }
    return out as Uint8Array[][];
  }

  /** Runs as POST /api/read batches of up to batchBytes, in parallel; results in run order. */
  private async readBatched(runs: { seg: Seg; start: number; end: number }[]): Promise<Uint8Array[]> {
    const groups: number[][] = [];
    let cur: number[] = [], size = 0;
    runs.forEach((r, n) => {
      if (cur.length && (size + r.end - r.start > this.batchBytes || cur.length >= 10_000)) {
        groups.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(n);
      size += r.end - r.start;
    });
    if (cur.length) groups.push(cur);
    const out: Uint8Array[] = new Array(runs.length);
    const site = decodeURIComponent(runs[0].seg.k.slice(0, runs[0].seg.k.indexOf("/")));
    await Promise.all(
      groups.map(async (g) => {
        const body = JSON.stringify({ site, reads: g.map((n) => [runs[n].seg.k, runs[n].start, runs[n].end - runs[n].start]) });
        const got = unframes(await this.post("/api/read", body));
        if (got.length !== g.length) throw new Error("read: wrong count");
        g.forEach((n, j) => {
          if (got[j].length !== runs[n].end - runs[n].start) throw new Error(`object ${runs[n].seg.k}: short read`);
          out[n] = got[j];
        });
        this.meter.readRequests++;
        this.meter.rangeRequests += g.length;
        this.reads += g.length;
        this.progress.done += got.reduce((a, b) => a + b.length, 0);
        this.progress.requests++;
        this.onProgress?.(this.progress);
      }),
    );
    return out;
  }

  private async post(path: string, body: string, retry = 2): Promise<Uint8Array> {
    const r = await fetch(this.url(path), { method: "POST", headers: { ...this.headers(), "content-type": "application/json" }, body });
    this.meter.requests++;
    this.meter.upBytes += body.length;
    if (!r.ok) {
      if (retry > 0 && r.status >= 500) return this.post(path, body, retry - 1);
      throw Object.assign(new Error(`${path}: ${r.status} ${await r.text()}`), { status: r.status });
    }
    const b = new Uint8Array(await r.arrayBuffer());
    this.meter.bytes += b.length;
    return b;
  }

  // ---------------------------------------------------------------- entities: filter-set blocks

  private fxKey(site: string, it: FxItem): string {
    if (it.open) return `open|${site}|${it.day}|${this.openPos(site).join(",")}|${it.segs.map((g) => g.k).join(",")}|${it.k}|${JSON.stringify(it.filters)}`;
    return `${it.segs[0].k}|fx|${it.segs.slice(1).map((g) => g.k).join(",")}|${it.k}|${JSON.stringify(it.filters)}`;
  }

  /** our log position and the last tail record id we hold (what an open day's block must match) */
  private openPos(site: string): [number, number] {
    const pos = this.tailAfter.get(site) ?? 0;
    const t = this.tails.get(site) ?? [];
    return [pos, t.length ? Math.max(pos, t[t.length - 1].id ?? pos) : pos];
  }

  /** Filter-set blocks: memory, IndexedDB, then one POST /api/fx for the rest (computed in the site's DO). */
  private async fxGet(site: string, items: FxItem[]): Promise<Uint8Array[]> {
    const keys = items.map((it) => this.fxKey(site, it));
    const out: (Uint8Array | undefined)[] = keys.map((k) => this.memGet(k));
    let miss = keys.map((_, i) => i).filter((i) => !out[i]);
    if (miss.length && this.idb) {
      const got = await this.idb.getMany("chunks", miss.map((i) => keys[i]));
      miss.forEach((i, n) => {
        if (!got[n]) return;
        out[i] = got[n];
        this.meter.idbBytes += got[n]!.length;
        this.memPut(keys[i], got[n]!);
      });
      miss = miss.filter((i) => !out[i]);
    }
    // one request per ~fxEvents events of input (the DO scans ~6-7M events/s: ~0.5 s of DO time per
    // request at the default), at most 800 items; requests run in parallel
    const groups: number[][] = [];
    let cur: number[] = [], ev = 0;
    for (const i of miss) {
      const n = items[i].segs.reduce((a, g) => a + g.n, 0);
      if (cur.length && (ev + n > this.fxEvents || cur.length >= 800)) {
        groups.push(cur);
        cur = [];
        ev = 0;
      }
      cur.push(i);
      ev += n;
    }
    if (cur.length) groups.push(cur);
    const [logPos, upTo] = this.openPos(site);
    await Promise.all(
      groups.map(async (part) => {
        const body = JSON.stringify({ site, items: part.map((i) => ({ day: items[i].day, segs: items[i].segs.map((g) => g.k), filters: items[i].filters, k: items[i].k, open: items[i].open ? { logPos, upTo } : undefined })) });
        const got = unframes(await this.post("/api/fx", body));
        if (got.length !== part.length) throw new Error("fx: wrong count");
        this.meter.fxRequests++;
        const fresh: [string, Uint8Array][] = [];
        part.forEach((i, n) => {
          const b = got[n].slice();
          out[i] = b;
          this.meter.fxBytes += b.length;
          this.meter.fxBlocks++;
          this.memPut(keys[i], b);
          if (!items[i].open) fresh.push([keys[i], b]); // open days: memory only
        });
        await this.idb?.putMany("chunks", fresh);
      }),
    );
    return out as Uint8Array[];
  }

  private async range(key: string, start: number, end: number, retry = 2): Promise<Uint8Array> {
    if (end === start) return new Uint8Array(0);
    const r = await fetch(this.url(`/api/o/${encodeURIComponent(key)}`), { headers: { ...this.headers(), range: `bytes=${start}-${end - 1}` } });
    this.meter.requests++;
    this.meter.rangeRequests++;
    this.reads++;
    if (!r.ok) {
      if (retry > 0 && r.status >= 500) return this.range(key, start, end, retry - 1);
      throw Object.assign(new Error(`object ${key}: ${r.status}`), { status: r.status });
    }
    const b = new Uint8Array(await r.arrayBuffer());
    // a server without Range support answers 200 with the whole object
    const out = r.status === 206 ? b : b.subarray(start, end);
    if (out.length !== end - start) throw new Error(`object ${key}: short read`);
    this.meter.bytes += b.length;
    this.progress.done += out.length;
    this.progress.requests++;
    this.onProgress?.(this.progress);
    return out;
  }

  // ---------------------------------------------------------------- results

  /** The data identity of a query: segment keys and tail counts of the days it touches. */
  private fingerprint(q: Query): string {
    const d0 = Math.floor(q.from / DAY_US), d1 = Math.floor((Math.max(q.to, q.from + 1) - 1) / DAY_US);
    const parts: string[] = [];
    for (const r of this.rowsOf(q.site)) if (r.day >= d0 && r.day <= d1) parts.push(r.day + ":" + r.segs.map((g) => g.k.slice(-8)).join(","));
    const tail = (this.tails.get(q.site) ?? []).filter((x) => x.day >= d0 && x.day <= d1).length;
    return parts.join(";") + "|t" + tail;
  }

  /**
   * Answers queries (one site) with the Wasm core: results from layer 3 where the data identity is
   * unchanged, the rest planned and executed over chunks from layers 2, 1 or the network.
   */
  async query(core: Core, qs: Query[], opts: { useRollups?: boolean; window?: boolean; results?: boolean } = {}) {
    this.core ??= core;
    const site = qs[0].site;
    const from = Math.min(...qs.map((q) => q.from));
    await this.days(site, Math.floor(from / DAY_US), 0);
    const keyOf = (q: Query) => JSON.stringify([{ ...q, id: undefined }, opts.useRollups ?? true, opts.window ?? false]) + this.fingerprint(q);
    const keys = qs.map(keyOf);
    const todo = opts.results === false ? qs : qs.filter((_, i) => !this.results.has(keys[i]));
    this.meter.resultHits += qs.length - todo.length;
    let stats = null;
    if (todo.length) {
      const m = this.metas.get(site)!;
      let r;
      try {
        r = await runQueries(core, this, todo, { ...opts, rows: { rows: m.rows, logPos: m.version }, tail: this.tails.get(site) ?? [] });
      } catch (e: any) {
        if (e?.status !== 404) throw e;
        // a segment was merged away and its grace period passed while we were offline: resync once
        await this.sync(site, m.from);
        const m2 = this.metas.get(site)!;
        r = await runQueries(core, this, todo, { ...opts, rows: { rows: m2.rows, logPos: m2.version }, tail: this.tails.get(site) ?? [] });
      }
      stats = r.stats;
      const got = r.results;
      todo.forEach((q, i) => this.results.set(keyOf(q), got[i]));
      if (this.results.size > 500) for (const k of [...this.results.keys()].slice(0, 100)) this.results.delete(k);
      return { results: qs.map((q, i) => ({ ...(todo.includes(q) ? got[todo.indexOf(q)] : this.results.get(keys[i])), id: q.id })), stats };
    }
    return { results: qs.map((q, i) => ({ ...this.results.get(keys[i]), id: q.id })), stats };
  }
}
