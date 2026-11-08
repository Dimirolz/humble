// The serverless core's orchestration: pure logic over Storage, Clock and the Wasm core. Every
// JS-hosted target (Cloudflare, Vercel, Netlify, Deno, the browser) runs this file unchanged.
import { Core, OP, CoreError, frame } from "./wasm.ts";
import { tzSpans } from "./tz.ts";
import type { Storage, Clock, Config, Manifest, DayEntry, LogRecord, Versioned } from "./interfaces.ts";
import { DAY_US } from "./interfaces.ts";

export interface Facts {
  body: string;
  ua: string;
  ip: string;
  country: string;
  city: string;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// per isolate/process: the day's salt is read once, not per request
const saltCache = new Map<number, string>();

export class Engine {
  private salts = saltCache;
  readonly core: Core;
  readonly st: Storage;
  readonly clock: Clock;
  readonly cfg: Config;
  constructor(core: Core, st: Storage, clock: Clock, cfg: Config) {
    this.core = core;
    this.st = st;
    this.clock = clock;
    this.cfg = cfg;
  }

  private async salt(day: number): Promise<string> {
    let s = this.salts.get(day);
    if (!s) {
      const b = await this.st.getSalt(day, true);
      if (!b) throw new Error("no salt");
      s = hex(b);
      if (this.salts.size > 8) this.salts.clear();
      this.salts.set(day, s);
    }
    return s;
  }

  /** One tracker request -> one raw log row. Returns null for bots and unknown sites (still 202 to the client). */
  async ingest(f: Facts, tsUs = this.clock.nowUs()): Promise<{ site: string; day: number } | { rejected: string }> {
    const day = Math.floor(tsUs / DAY_US);
    const salt = await this.salt(day);
    let r;
    try {
      r = this.core.call(OP.ingest, { ...f, ts: tsUs, salt, sites: this.cfg.sites });
    } catch (e) {
      if (e instanceof CoreError) return { rejected: e.message };
      throw e;
    }
    await this.st.appendEvents([{ site: r.json.site, day: r.json.day, data: r.bufs[0] }]);
    return { site: r.json.site, day: r.json.day };
  }

  /** Many requests' facts at once (test mode bulk loading; same core path as ingest). */
  async ingestMany(items: (Facts & { ts: number })[]): Promise<number> {
    const recs: LogRecord[] = [];
    for (const it of items) {
      const day = Math.floor(it.ts / DAY_US);
      const salt = await this.salt(day);
      try {
        const r = this.core.call(OP.ingest, { ...it, salt, sites: this.cfg.sites });
        recs.push({ site: r.json.site, day: r.json.day, data: r.bufs[0] });
      } catch (e) {
        if (!(e instanceof CoreError)) throw e;
      }
    }
    if (recs.length) await this.st.appendEvents(recs);
    return recs.length;
  }

  async manifest(): Promise<Versioned<Manifest>> {
    return (await this.st.getManifest()) ?? { version: 0, body: { v: 1, logPos: null, sites: {} } };
  }

  /**
   * Folds up to cfg.compactBatch raw events into their (site, day) blobs and rollups, then swaps the
   * manifest atomically and trims the log. Crash-safe: blobs are immutable and new keys are written
   * before the manifest points at them; the log is trimmed only after the swap.
   */
  async compact(): Promise<CompactStats> {
    const t0 = Date.now();
    const cm0 = this.core.coreMs;
    const m = await this.manifest();
    const { recs, pos } = await this.st.readLog(m.body.logPos, this.cfg.compactBatch);
    const stats: CompactStats = { events: recs.length, days: 0, more: false, conflict: false, coreMs: 0, wallMs: 0, blobBytes: 0 };
    if (recs.length === 0) return stats;
    const groups = new Map<string, LogRecord[]>();
    for (const r of recs) {
      const k = r.site + "\u0000" + r.day;
      let g = groups.get(k);
      if (!g) groups.set(k, (g = []));
      g.push(r);
    }
    const next: Manifest = structuredClone(m.body);
    next.logPos = pos;
    const written: string[] = [];
    const replaced: string[] = [];
    const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    for (const [k, g] of groups) {
      const [site, dayS] = k.split("\u0000");
      const day = +dayS;
      const old = m.body.sites[site]?.days[day];
      const oldBlob = old ? ((await this.st.getBlob(old.blob))?.[0] ?? null) : null;
      if (old && !oldBlob) throw new Error(`blob ${old.blob} missing`);
      const r = this.core.call(OP.compact, { site, day }, [oldBlob ?? new Uint8Array(0), frame(g.map((x) => x.data))]);
      const base = `${encodeURIComponent(site)}/${day}/${tag}`;
      await this.st.putBlob(base + ".d", r.bufs[0]);
      await this.st.putBlob(base + ".r", r.bufs[1]);
      written.push(base + ".d", base + ".r");
      if (old) replaced.push(old.blob, old.rollup);
      const e: DayEntry = { blob: base + ".d", size: r.bufs[0].length, offs: r.json.offs, rollup: base + ".r", rsize: r.bufs[1].length, roffs: r.json.roffs, n: r.json.n, visitors: r.json.visitors, sessions: r.json.sessions };
      (next.sites[site] ??= { days: {} }).days[day] = e;
      stats.days++;
      stats.blobBytes += r.bufs[0].length + r.bufs[1].length;
    }
    if (!(await this.st.casManifest(m.version, next))) {
      await this.st.deleteBlobs(written);
      return { ...stats, conflict: true, more: true };
    }
    await this.st.trimLog(pos, this.clock.nowUs());
    if (replaced.length) await this.st.deleteBlobs(replaced);
    stats.more = recs.length >= this.cfg.compactBatch;
    stats.coreMs = this.core.coreMs - cm0;
    stats.wallMs = Date.now() - t0;
    return stats;
  }

  /** Runs compaction until the log is drained (cron; lazy triggers call compact() once). */
  async compactAll(maxRuns = 50): Promise<CompactStats[]> {
    const out: CompactStats[] = [];
    for (let i = 0; i < maxRuns; i++) {
      const s = await this.compact();
      out.push(s);
      if (!s.more) break;
    }
    return out;
  }

  async maintenance(): Promise<void> {
    if (this.cfg.testMode) return; // test data lives in the past; its salts must survive
    const today = Math.floor(this.clock.nowUs() / DAY_US);
    await this.st.dropSaltsBefore(today - this.cfg.saltGraceDays);
  }
}

export interface CompactStats {
  events: number;
  days: number;
  more: boolean;
  conflict: boolean;
  coreMs: number;
  wallMs: number;
  blobBytes: number;
}

export interface Query {
  id?: string;
  site: string;
  from: number;
  to: number;
  tz?: string;
  filters?: { dim: string; op: string; values: string[] }[];
  group_by?: string;
  metrics?: number;
  order_by?: string;
  limit?: number;
}

export interface QueryStats {
  coreMs: number;
  bytes: number; // blob bytes read
  fetches: number;
  rollupDays: number;
  scanDays: number;
  mergeDays: number;
}

/**
 * Read side of the core, usable by any host that can read the manifest, blobs and the log tail: the
 * Worker (from D1/R2) and the browser (over HTTP, with immutable blobs cached).
 */
export interface ReadSource {
  manifest(): Promise<Manifest>;
  tail(site: string, since: unknown): Promise<LogRecord[]>;
  blobRanges(key: string, ranges: [number, number][]): Promise<Uint8Array[]>;
  blob(key: string): Promise<Uint8Array>;
}

export function storageSource(st: Storage): ReadSource {
  return {
    async manifest() {
      return (await st.getManifest())?.body ?? { v: 1, logPos: null, sites: {} };
    },
    async tail(site, since) {
      const out: LogRecord[] = [];
      let pos = since;
      for (;;) {
        const r = await st.readLog(pos, 10_000);
        for (const x of r.recs) if (x.site === site) out.push(x);
        if (r.recs.length < 10_000) break;
        pos = r.pos;
      }
      return out;
    },
    async blobRanges(key, ranges) {
      const r = await st.getBlob(key, ranges);
      if (!r) throw new Error(`blob ${key} missing`);
      return r;
    },
    async blob(key) {
      const r = await st.getBlob(key);
      if (!r) throw new Error(`blob ${key} missing`);
      return r[0];
    },
  };
}

/** Runs queries for one site: plan in the core, fetch exactly what the plan asks, execute in the core. */
export async function runQueries(core: Core, src: ReadSource, qs: Query[], opts: { useRollups?: boolean; manifest?: Manifest } = {}) {
  const st: QueryStats = { coreMs: 0, bytes: 0, fetches: 0, rollupDays: 0, scanDays: 0, mergeDays: 0 };
  if (qs.length === 0) return { results: [], stats: st };
  const site = qs[0].site;
  if (qs.some((q) => q.site !== site)) throw new Error("one site per call");
  const cm0 = core.coreMs;
  const m = opts.manifest ?? (await src.manifest());
  const days = m.sites[site]?.days ?? {};
  const tail = await src.tail(site, m.logPos);
  const tailByDay = new Map<number, Uint8Array[]>();
  for (const r of tail) {
    let g = tailByDay.get(r.day);
    if (!g) tailByDay.set(r.day, (g = []));
    g.push(r.data);
  }
  const queries = qs.map((q) => ({ ...q, spans: tzSpans(q.tz, q.from, q.to) }));
  const all = new Set<number>([...Object.keys(days).map(Number), ...tailByDay.keys()]);
  const avail = [...all].sort((a, b) => a - b).map((d) => ({ day: d, blob: !!days[d], rollup: !!days[d], tail: tailByDay.has(d) }));
  const useRollups = opts.useRollups ?? true;
  const plan = core.call(OP.plan, { queries, days: avail, use_rollups: useRollups }).json.days as { day: number; rollup: number[]; tail: boolean; cols: number[] }[];
  const parts = await Promise.all(
    plan.map(async (p) => {
      const e = days[p.day];
      const bufs: Uint8Array[] = [];
      const ranged = async (key: string, offs: number[], idx: number[]) => {
        const got = await src.blobRanges(key, idx.map((c) => [offs[c], offs[c + 1] - offs[c]] as [number, number]));
        for (const g of got) st.bytes += g.length;
        st.fetches++;
        bufs.push(...got);
      };
      if (p.rollup.length) await ranged(e.rollup, e.roffs, p.rollup);
      if (p.cols.length) await ranged(e.blob, e.offs, p.cols);
      if (p.tail) bufs.push(frame(tailByDay.get(p.day) ?? []));
      return bufs;
    }),
  );
  const r = core.call(OP.execute, { queries, days: plan, use_rollups: useRollups }, parts.flat());
  st.coreMs = core.coreMs - cm0;
  const results = (r.json.results as any[]).map((x, i) => ({ id: qs[i].id, rows: x.rows, stats: x.stats }));
  for (const x of results) {
    st.rollupDays += x.stats.rollup_days;
    st.scanDays += x.stats.scan_days;
    st.mergeDays += x.stats.merge_days;
  }
  return { results, stats: st };
}
