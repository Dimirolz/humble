// The browser's normalized cache (Apollo-style) over the Worker's read API:
//   entities  segment chunks, keyed "segKey|phys" (segKey = site/day/content-hash, so a key's bytes never change)
//   root      the manifest: per (site, day) the list of segments with chunk directories, plus the log tail;
//             synced by diff (rows written after the version we hold), persisted with the chunks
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

const DAY_US = 86_400_000_000;

export interface Meter {
  bytes: number; // body bytes over the network
  requests: number;
  rangeRequests: number;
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
  meter: Meter = { bytes: 0, requests: 0, rangeRequests: 0, idbBytes: 0, memBytes: 0, resultHits: 0, syncMs: 0 };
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
  persisted: boolean | null = null;

  constructor(base: string, token: string, opts: { persist?: boolean; memBytes?: number; core?: Core } = {}) {
    this.base = base;
    this.token = token;
    this.idb = opts.persist === false ? null : new Idb("humble-v2");
    this.memMax = opts.memBytes ?? 64 << 20;
    this.core = opts.core ?? null;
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
    for (const k of [...this.mem.keys()]) {
      const seg = k.slice(0, k.indexOf("|"));
      if (seg.startsWith(pre) && !live.has(seg)) this.memDrop(k);
    }
    if (!this.idb) return;
    const dead = (await this.idb.keys("chunks")).filter((k) => {
      if (!k.startsWith(pre)) return false;
      const seg = k.slice(0, k.indexOf("|"));
      const day = +seg.slice(pre.length, seg.lastIndexOf("/"));
      return day >= m.from && !live.has(seg);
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
    const keys = phys.map((p) => `${seg.k}|${p}`);
    const out: (Uint8Array | undefined)[] = keys.map((k) => this.memGet(k));
    for (const b of out) if (b) this.meter.memBytes += b.length;
    let miss = phys.filter((_, i) => !out[i]);
    if (miss.length && this.idb) {
      const got = await this.idb.getMany("chunks", miss.map((p) => `${seg.k}|${p}`));
      const dec = this.decode(got.map((b) => b ?? new Uint8Array(0)));
      miss.forEach((p, j) => {
        if (!got[j]) return;
        this.meter.idbBytes += got[j]!.length;
        const i = phys.indexOf(p);
        out[i] = dec[j];
        this.memPut(keys[i], dec[j]);
      });
      miss = phys.filter((_, i) => !out[i]);
    }
    if (miss.length) {
      const runs = coalesce(seg.offs, miss);
      const total = runs.reduce((a, r) => a + r.end - r.start, 0);
      this.progress.total += total;
      this.onProgress?.(this.progress);
      const bytes = await Promise.all(runs.map((r) => this.range(seg.k, r.start, r.end)));
      const fresh: [string, Uint8Array][] = [];
      runs.forEach((r, i) => {
        for (const p of r.ids) fresh.push([`${seg.k}|${p}`, bytes[i].slice(seg.offs[p] - r.start, seg.offs[p + 1] - r.start)]);
      });
      await this.idb?.putMany("chunks", fresh);
      const dec = this.decode(fresh.map(([, b]) => b));
      fresh.forEach(([k], j) => {
        const i = keys.indexOf(k);
        out[i] = dec[j];
        this.memPut(k, dec[j]);
      });
    }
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
