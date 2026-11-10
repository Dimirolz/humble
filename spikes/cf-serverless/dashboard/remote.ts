// The thin dashboard's data layer: every query is computed by the server (on Cloudflare
// the site's Durable Object, src/core/serve.ts). The browser keeps the answers, keyed by the query, with
// the etag the server gave (a hash of the query and the segments/log records it read):
//   memory -> IndexedDB ("humble-results") -> POST /api/query with the etags held; the server answers
//   {same: true} for those whose data did not change, rows for the rest.
// So a warm reload is one small request, and a 30 s realtime poll is the same request with rt: true.
// No Wasm, no chunk cache.
import type { Query } from "../src/core/engine.ts";
import type { Backend, TestOpts, ViewReply } from "./backend.ts";

export interface RemoteMeter {
  bytes: number; // response bodies
  upBytes: number; // request bodies
  requests: number;
  computed: number; // queries the server computed
  same: number; // queries answered by an etag match (rows from this browser's cache)
  memHits: number; // cache entries found in memory
  idbHits: number; // ... in IndexedDB
}

interface Entry {
  etag: string;
  rows: any[];
  t: number;
}

const MAX_ENTRIES = 600;

class ResultDb {
  private db: Promise<IDBDatabase | null>;
  constructor(name: string) {
    this.db = new Promise((res) => {
      if (typeof indexedDB === "undefined") return res(null);
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("results");
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
      r.onblocked = () => res(null);
    });
  }
  async getMany(keys: string[]): Promise<(Entry | undefined)[]> {
    const db = await this.db;
    if (!db || !keys.length) return keys.map(() => undefined);
    return new Promise((res) => {
      const t = db.transaction("results", "readonly");
      const s = t.objectStore("results");
      const out: (Entry | undefined)[] = new Array(keys.length);
      keys.forEach((k, i) => {
        const r = s.get(k);
        r.onsuccess = () => (out[i] = r.result);
      });
      t.oncomplete = () => res(out);
      t.onerror = t.onabort = () => res(keys.map(() => undefined));
    });
  }
  /** puts, then drops the oldest entries beyond MAX_ENTRIES */
  async putMany(items: [string, Entry][]) {
    const db = await this.db;
    if (!db || !items.length) return;
    await new Promise<void>((res) => {
      const t = db.transaction("results", "readwrite");
      const s = t.objectStore("results");
      for (const [k, v] of items) s.put(v, k);
      const c = s.count();
      c.onsuccess = () => {
        if (c.result <= MAX_ENTRIES) return;
        const all: [IDBValidKey, number][] = [];
        s.openCursor().onsuccess = (e) => {
          const cur = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (cur) {
            all.push([cur.key, (cur.value as Entry).t]);
            cur.continue();
          } else {
            all.sort((a, b) => a[1] - b[1]);
            for (const [k] of all.slice(0, all.length - MAX_ENTRIES)) s.delete(k);
          }
        };
      };
      t.oncomplete = t.onerror = t.onabort = () => res();
    });
  }
  async clear() {
    const db = await this.db;
    if (!db) return;
    await new Promise<void>((res) => {
      const t = db.transaction("results", "readwrite");
      t.objectStore("results").clear();
      t.oncomplete = t.onerror = t.onabort = () => res();
    });
  }
}

export class RemoteStore {
  meter: RemoteMeter = { bytes: 0, upBytes: 0, requests: 0, computed: 0, same: 0, memHits: 0, idbHits: 0 };
  base: string;
  token: string;
  private idb: ResultDb | null;
  private mem = new Map<string, Entry>();

  constructor(base: string, token: string, opts: { persist?: boolean } = {}) {
    this.base = base;
    this.token = token;
    this.idb = opts.persist === false ? null : new ResultDb("humble-results");
  }

  private url(path: string): string {
    return (this.base.endsWith("/") ? this.base : this.base + "/") + path.replace(/^\//, "");
  }

  async reset() {
    this.mem.clear();
    await this.idb?.clear();
  }

  /** The cache key of a query: its canonical form without the id. */
  static key(q: Query, useRollups: boolean): string {
    const { id: _id, ...rest } = q as Query & { id?: string };
    return JSON.stringify([rest, useRollups]);
  }

  /** Cached rows of every query (memory, then IndexedDB), or null if any is missing. */
  async peek(qs: Query[], useRollups = true): Promise<{ id?: string; rows: any[] }[] | null> {
    const keys = qs.map((q) => RemoteStore.key(q, useRollups));
    const held: (Entry | undefined)[] = keys.map((k) => this.mem.get(k));
    const miss = held.map((h, i) => (h ? -1 : i)).filter((i) => i >= 0);
    if (miss.length) {
      if (!this.idb) return null;
      const got = await this.idb.getMany(miss.map((i) => keys[i]));
      miss.forEach((i, j) => {
        if (got[j]) {
          held[i] = got[j];
          this.mem.set(keys[i], got[j]!);
        }
      });
    }
    return held.every(Boolean) ? held.map((h, i) => ({ id: qs[i].id, rows: h!.rows })) : null;
  }

  /**
   * Answers queries: cached entries are sent as etags, the server computes the rest. rt / meta ride
   * along in the same request.
   */
  async query(qs: Query[], o: { useRollups?: boolean; rt?: boolean; now?: number; meta?: boolean; site?: string; cache?: boolean } = {}) {
    const ur = o.useRollups ?? true;
    const keys = qs.map((q) => RemoteStore.key(q, ur));
    const held: (Entry | undefined)[] = o.cache === false ? keys.map(() => undefined) : keys.map((k) => this.mem.get(k));
    for (const h of held) if (h) this.meter.memHits++;
    const miss = held.map((h, i) => (h ? -1 : i)).filter((i) => i >= 0);
    if (miss.length && this.idb && o.cache !== false) {
      const got = await this.idb.getMany(miss.map((i) => keys[i]));
      miss.forEach((i, j) => {
        if (got[j]) {
          held[i] = got[j];
          this.mem.set(keys[i], got[j]!);
          this.meter.idbHits++;
        }
      });
    }
    const body = JSON.stringify({
      site: o.site ?? qs[0]?.site, queries: qs, use_rollups: ur, have: held.map((h) => h?.etag ?? null),
      rt: o.rt ? (o.now !== undefined ? { now: o.now } : true) : undefined, meta: o.meta || undefined,
    });
    const r = await fetch(this.url("/api/query"), { method: "POST", headers: { ...(this.token ? { authorization: "Bearer " + this.token } : {}), "content-type": "application/json" }, body });
    this.meter.requests++;
    this.meter.upBytes += body.length;
    const text = await r.text();
    this.meter.bytes += text.length;
    if (r.status === 401) throw Object.assign(new Error("unauthorized"), { status: 401 });
    if (!r.ok) throw Object.assign(new Error(`query: ${r.status} ${text}`), { status: r.status });
    const j = JSON.parse(text) as { results: { id?: string; etag: string; rows?: any[]; same?: boolean }[]; rt?: any; meta?: any; stats?: any[] };
    const fresh: [string, Entry][] = [];
    let changed = false;
    const t = Date.now();
    const results = j.results.map((x, i) => {
      if (x.same && held[i]) {
        this.meter.same++;
        return { id: qs[i].id, rows: held[i]!.rows };
      }
      if (x.same) throw new Error("query: server said same for a result this browser does not hold");
      this.meter.computed++;
      changed = true;
      const e = { etag: x.etag, rows: x.rows ?? [], t };
      this.mem.set(keys[i], e);
      fresh.push([keys[i], e]);
      return { id: qs[i].id, rows: e.rows };
    });
    if (this.mem.size > MAX_ENTRIES) for (const k of [...this.mem.keys()].slice(0, this.mem.size - MAX_ENTRIES)) this.mem.delete(k);
    if (o.cache !== false) await this.idb?.putMany(fresh);
    return { results, rt: j.rt, meta: j.meta, stats: j.stats ?? [], changed };
  }
}

export function remoteBackend(token: string): Backend {
  let store = new RemoteStore(".", token);
  const kb = (n: number) => (n / 1024).toFixed(1) + " KiB";
  return {
    mode: "remote",
    setToken(t) {
      store = new RemoteStore(".", t);
    },
    async view(qs, o): Promise<ViewReply> {
      const m0 = { ...store.meter };
      const t0 = performance.now();
      const r = await store.query(qs, { rt: o.rt, now: o.now });
      const d = (k: keyof RemoteMeter) => store.meter[k] - m0[k];
      return {
        results: r.results, rt: r.rt, changed: r.changed,
        how: `computed by the server: ${d("computed")} queries computed, ${d("same")} unchanged (from this browser's cache), ${kb(d("bytes"))} in ${d("requests")} request, ${Math.round(performance.now() - t0)} ms`,
      };
    },
    peek: (qs) => store.peek(qs),
    async anchor(site) {
      const r = await store.query([], { site, meta: true });
      return { lastDay: r.meta?.lastDay ?? null, newest: r.meta?.newest ?? 0 };
    },
    async test(qs, o: TestOpts) {
      const s = o.cache === false ? new RemoteStore(".", store.token, { persist: false }) : store;
      if (o.cold) await s.reset();
      const m0 = { ...s.meter };
      const t0 = performance.now();
      const r = await s.query(qs, { useRollups: o.useRollups, cache: o.cache });
      const meter = Object.fromEntries(Object.entries(s.meter).map(([k, v]) => [k, v - (m0 as any)[k]]));
      return { results: r.results, meter, ms: performance.now() - t0, stats: r.stats };
    },
  };
}
