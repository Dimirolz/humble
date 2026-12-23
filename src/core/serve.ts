// Queries answered where the data lives: the site's Durable Object on Cloudflare (the
// Worker only forwards), the Worker itself in the D1 mode, the Node server. One function for the
// dashboard and for agents (POST /api/query):
//   - every query gets an etag: a hash of the query and of the data it reads (the segment keys of its
//     days, and its days' log tail records). A client that sends the etag it holds (`have`) gets
//     {same: true} instead of rows, so a warm reload is one small request;
//   - filter-set blocks answer whatever they can (with `prefer`, before rollups too) and go through the
//     host's block cache: a sealed day's block is computed once, not once per cold browser;
//   - `rt` adds the realtime numbers (the last 5 minutes) to the same request.
import { runQueries, storageSource, type Query, type QueryStats } from "./engine.ts";
import { cachedBlocks, type BlockCache } from "./fx.ts";
import type { Core } from "./wasm.ts";
import type { DayRow, LogRecord, Storage } from "./interfaces.ts";
import { DAY_US } from "./interfaces.ts";

/** bump when results of the same data may change (core semantics) */
export const ETAG_VERSION = "1";

export interface ServeOpts {
  useRollups?: boolean;
  /** etags the client holds, aligned with the queries */
  have?: (string | null | undefined)[];
  /** realtime too: the 5 minutes before `now` (µs) */
  rt?: { now: number } | null;
  /** first/last day with data and the newest event time (test-mode dashboards anchor on it) */
  meta?: boolean;
  cache?: BlockCache | null;
  codec?: number;
  /** filter-set blocks before rollups (a host with a block cache) */
  prefer?: boolean;
  /** filter-set blocks at all (off: the v0.3 plan, rollups and scans) */
  fx?: boolean;
  /** block misses are computed in groups of this many stored events, yielding in between (0: one go) */
  yieldEvents?: number;
  /**
   * one etag for the whole answer (the v1 dashboard API): hashOf(per-query etags) is returned as `etag`, and
   * when it equals `haveAll` nothing is computed (every result `same`)
   */
  combined?: { hashOf: (etags: string[]) => string; haveAll?: string | null };
}

export interface ServedResult {
  id?: string;
  etag: string;
  rows?: any[];
  same?: true;
}

export interface ServeReply {
  results: ServedResult[];
  stats: QueryStats | null;
  rt?: { totals: any; pages: any[]; now: number };
  meta?: { firstDay: number | null; lastDay: number | null; newest: number };
  /** the combined etag (ServeOpts.combined) */
  etag?: string;
}

/** FNV-1a, two 32-bit lanes (64 bits): an identity, not a security boundary */
export function hash64(s: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c ^ (a >>> 7), 0x01000193);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

const dayRange = (q: Query): [number, number] => [Math.floor(q.from / DAY_US), Math.floor((Math.max(q.to, q.from + 1) - 1) / DAY_US)];

/** The data identity of a query: its canonical form, the options, the segments and tail records of its days. */
export function queryEtag(q: Query, useRollups: boolean, rows: DayRow[], tail: LogRecord[]): string {
  const [d0, d1] = dayRange(q);
  const parts: string[] = [ETAG_VERSION, JSON.stringify({ ...q, id: undefined }), useRollups ? "r" : "n"];
  for (const r of rows) if (r.day >= d0 && r.day <= d1) parts.push(r.day + ":" + r.segs.map((g) => g.k.slice(g.k.lastIndexOf("/") + 1)).join(","));
  let n = 0, last = 0;
  for (const t of tail) if (t.day >= d0 && t.day <= d1) { n++; last = Math.max(last, t.id ?? n); }
  parts.push(`t${n}:${last}`);
  return hash64(parts.join(";"));
}

/** Answers queries of one site from storage, in one snapshot. */
export async function serveQueries(core: Core, st: Storage, site: string, qs: Query[], o: ServeOpts = {}): Promise<ServeReply> {
  if (qs.some((q) => q.site !== site)) throw new Error("one site per call");
  const useRollups = o.useRollups ?? true;
  const wins = o.rt ? [o.rt.now - 300_000_000, o.rt.now + 60_000_000] : [];
  const ts = [...qs.flatMap((q) => [q.from, Math.max(q.to, q.from + 1) - 1]), ...wins];
  const d0 = o.meta ? -1e9 : ts.length ? Math.floor(Math.min(...ts) / DAY_US) : 0;
  const d1 = o.meta ? 1e9 : ts.length ? Math.floor(Math.max(...ts) / DAY_US) : -1;
  const snap = await st.snapshot(site, d0, d1);
  const rows = snap.rows.filter((r) => r.site === site);
  const tail = snap.tail.filter((r) => r.site === site);
  const logPos = snap.state?.body.logPos ?? null;
  const src = storageSource(st);
  if (o.fx !== false) {
    src.fxOpen = true;
    src.fx = async (s, items) => {
      const r = await cachedBlocks(core, st, s, items, o.codec ?? 1, o.cache ?? null, o.yieldEvents ?? 0);
      if (!r) throw new Error("fx: a segment is gone");
      return r;
    };
  }
  const etags = qs.map((q) => queryEtag(q, useRollups, rows, tail));
  const all = o.combined ? o.combined.hashOf(etags) : undefined;
  const todo = all !== undefined && all === o.combined!.haveAll ? [] : qs.map((_, i) => i).filter((i) => !o.have || o.have[i] !== etags[i]);
  const out: ServeReply = { results: qs.map((q, i) => ({ id: q.id, etag: etags[i], same: true as const })), stats: null };
  if (all !== undefined) out.etag = all;
  if (todo.length) {
    const r = await runQueries(core, src, todo.map((i) => qs[i]), { useRollups, fxPrefer: o.prefer, rows: { rows, logPos }, tail });
    todo.forEach((i, j) => (out.results[i] = { id: qs[i].id, etag: etags[i], rows: r.results[j].rows }));
    out.stats = r.stats;
  }
  if (o.rt) {
    const base = { site, from: wins[0], to: wins[1], tz: "UTC" };
    const r = await runQueries(core, src, [{ ...base, id: "totals" }, { ...base, id: "pages", group_by: "path", limit: 5 }], { useRollups: true, window: true, rows: { rows, logPos }, tail });
    out.rt = { totals: r.results[0].rows[0], pages: r.results[1].rows, now: o.rt.now };
  }
  if (o.meta) {
    let newest = 0;
    for (const r of rows) for (const g of r.segs) newest = Math.max(newest, g.tmax);
    const days = [...rows.filter((r) => r.segs.length).map((r) => r.day), ...tail.map((t) => t.day)];
    out.meta = { firstDay: days.length ? Math.min(...days) : null, lastDay: days.length ? Math.max(...days) : null, newest };
  }
  return out;
}

/** Validates a POST /api/query body: {queries, use_rollups?, have?, rt?, meta?} (the core validates each query). */
export function readQueryBody(b: any): { queries: Query[]; use_rollups?: boolean; have?: (string | null)[]; rt?: boolean | { now?: number }; meta?: boolean; site?: string } | string {
  if (!b || typeof b !== "object") return "body: {queries}";
  const qs = b.queries ?? [];
  if (!Array.isArray(qs) || qs.length > 64 || !qs.every((q: unknown) => q && typeof q === "object")) return "queries: 0-64 query objects";
  if (!qs.length && !b.rt && !b.meta) return "queries: 1-64 query objects";
  if (b.have !== undefined && (!Array.isArray(b.have) || b.have.length !== qs.length || !b.have.every((h: unknown) => h === null || (typeof h === "string" && h.length <= 64)))) return "have: one etag (or null) per query";
  if (b.site !== undefined && typeof b.site !== "string") return "site: a string";
  return { ...b, queries: qs };
}
