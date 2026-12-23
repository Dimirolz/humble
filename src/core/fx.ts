// Filter-set blocks ("FX"): the partial aggregates of one day under one filter set,
// computed where the segments live and cached by the browser.
//
// A filtered dashboard view (country = DE, path = /x, any filter set) needs per day the totals, the day
// series and ten top lists under the filters. Those are sums over the day's visitor-disjoint slices, so
// the core computes them as one small block per (day, filter set, split slot k): own metrics plus a
// list per dashboard dimension, each for the whole UTC day and for its pieces [0, k) and [k, 96) (the
// local midnight; so local-day buckets and partial first/last days need no raw data either).
// The block of a sealed day never changes: its identity is the day's segment keys, the filters and k.
//
// Where it runs: POST /api/fx. In DO mode the whole request runs inside the site's Durable Object
// (`ReadSession.fx`): it reads the scan columns from its own SQLite and returns ~1-30 KB per day
// instead of the ~450 KB per day (at 1M pageviews/month) the browser would fetch to scan them itself.
// Open days (parts + log tail, not additive) get a block too: computed over the merge of the parts and
// the tail records up to the reader's position, so it matches the reader's view exactly. In the browser
// such a block is cached in memory only (its identity changes with every new tail record).
import type { Core } from "./wasm.ts";
import { OP, frame } from "./wasm.ts";
import { coalesce, sliceRuns } from "./engine.ts";
import type { LogPos, Seg, Storage } from "./interfaces.ts";

export interface FxFilter {
  dim: string;
  op: string;
  values: string[];
}

/** One block to compute: the day's additive segments (sealed shards, or the single segment). */
export interface FxItem {
  day: number;
  segs: Seg[];
  filters: FxFilter[];
  k: number;
  /** open day: all its parts, plus its log tail records (data) at the reader's log position */
  open?: { tail: Uint8Array[]; logPos: LogPos; upTo: number | null };
}

/** The wire form of an item: segment keys instead of directories (the server resolves them). */
export interface FxWireItem {
  day: number;
  segs: string[];
  filters: FxFilter[];
  k: number;
  /** open day: the reader's log position (manifest) and the last tail record id it holds */
  open?: { logPos: number; upTo: number };
}

const colsCache = new Map<string, number[]>();

/** Computes blocks from the segments' scan columns (one core call per item). */
export async function fxBlocks(core: Core, st: Pick<Storage, "getObject">, site: string, items: FxItem[], codec = 1): Promise<Uint8Array[] | null> {
  const out: (Uint8Array | null)[] = await Promise.all(
    items.map(async (it) => {
      const fk = (it.open ? "o" : "s") + JSON.stringify(it.filters);
      let phys = colsCache.get(fk);
      if (!phys) {
        phys = core.call(OP.fxCols, { site, filters: it.filters, open: !!it.open }).json.chunks as number[];
        if (colsCache.size > 256) colsCache.clear();
        colsCache.set(fk, phys);
      }
      const per = await Promise.all(
        it.segs.map(async (g) => {
          const runs = coalesce(g.offs, phys!);
          const got = await st.getObject(g.k, runs.map((r) => [r.start, r.end - r.start] as [number, number]));
          return got ? sliceRuns(g.offs, phys!, runs, got) : null;
        }),
      );
      if (per.some((x) => !x)) return null;
      const bufs = per.flat() as Uint8Array[];
      if (it.open) bufs.push(frame(it.open.tail));
      const r = core.call(OP.fxBlock, { site, filters: it.filters, k: it.k, day: it.day, nseg: it.segs.length, codec, open: !!it.open }, bufs);
      return r.bufs[0].slice();
    }),
  );
  return out.some((x) => !x) ? null : (out as Uint8Array[]);
}

/**
 * Serves wire items: resolves segment keys against the manifest (all must be current segments of their
 * day), then computes. null = a key is not current (the client's manifest is stale: it resyncs).
 */
export async function serveFx(core: Core, st: Storage, site: string, items: FxWireItem[], codec = 1): Promise<Uint8Array[] | null> {
  if (!items.length) return [];
  const days = items.map((i) => i.day);
  const rows = await st.getDays(site, Math.min(...days), Math.max(...days));
  // open days: one snapshot (manifest + tail) per day, consistent with the reader's position
  const snaps = new Map<number, Awaited<ReturnType<Storage["snapshot"]>>>();
  const resolved: FxItem[] = [];
  for (const it of items) {
    let row = rows.find((r) => r.site === site && r.day === it.day);
    let open: FxItem["open"];
    if (it.open) {
      let s = snaps.get(it.day);
      if (!s) snaps.set(it.day, (s = await st.snapshot(site, it.day, it.day)));
      if ((s.state?.body.logPos ?? null) !== it.open.logPos) return null;
      row = s.rows.find((r) => r.site === site && r.day === it.day);
      const recs = s.tail.filter((r) => r.site === site && r.day === it.day);
      if (recs.some((r) => r.id === undefined)) return null;
      open = { tail: recs.filter((r) => r.id! <= it.open!.upTo).map((r) => r.data), logPos: it.open.logPos, upTo: it.open.upTo };
      if ((row?.segs.filter((g) => !g.rollupOnly).length ?? 0) !== it.segs.length) return null;
    } else if (!it.segs.length) return null;
    const segs = it.segs.map((k) => row?.segs.find((g) => g.k === k && !g.rollupOnly));
    if (segs.some((g) => !g)) return null;
    resolved.push({ day: it.day, segs: segs as Seg[], filters: it.filters, k: it.k, open });
  }
  return fxBlocks(core, st, site, resolved, codec);
}

/** Validates a POST /api/fx body (shape and bounds only; the core validates filters). */
export function readFxBody(b: any): { site: string; items: FxWireItem[] } | string {
  if (!b || typeof b !== "object" || typeof b.site !== "string" || !Array.isArray(b.items)) return "body: {site, items}";
  if (b.items.length > 800) return "items: at most 800";
  for (const it of b.items) {
    if (!it || !Number.isInteger(it.day) || !Number.isInteger(it.k) || it.k < 0 || it.k > 95) return "item: {day, segs, filters, k}";
    if (!Array.isArray(it.segs) || (!it.segs.length && !it.open) || it.segs.length > 4096 || !it.segs.every((s: unknown) => typeof s === "string" && s.length < 512)) return "item.segs: 1-4096 keys";
    if (it.open !== undefined && (!it.open || !Number.isSafeInteger(it.open.logPos) || !Number.isSafeInteger(it.open.upTo))) return "item.open: {logPos, upTo}";
    if (!Array.isArray(it.filters) || it.filters.length > 16) return "item.filters: at most 16";
  }
  return { site: b.site, items: b.items };
}

/** Binary frames: u32 n | u32 len[n] | bytes (little-endian). */
export function frames(bufs: Uint8Array[]): Uint8Array {
  const total = 4 + 4 * bufs.length + bufs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, bufs.length, true);
  let p = 4 + 4 * bufs.length;
  bufs.forEach((b, i) => {
    dv.setUint32(4 + 4 * i, b.length, true);
    out.set(b, p);
    p += b.length;
  });
  return out;
}

export function unframes(b: Uint8Array): Uint8Array[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint32(0, true);
  if (4 + 4 * n > b.length) throw new Error("frames: short");
  const out: Uint8Array[] = [];
  let p = 4 + 4 * n;
  for (let i = 0; i < n; i++) {
    const l = dv.getUint32(4 + 4 * i, true);
    if (p + l > b.length) throw new Error("frames: short");
    out.push(b.subarray(p, p + l));
    p += l;
  }
  if (p !== b.length) throw new Error("frames: trailing bytes");
  return out;
}

/** Reads many ranges of many objects (POST /api/read): grouped per object, results in request order. */
export async function readMany(st: Pick<Storage, "getObject">, reads: [string, number, number][]): Promise<Uint8Array[] | null> {
  const byKey = new Map<string, number[]>();
  reads.forEach(([k], i) => (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(i));
  const out: Uint8Array[] = new Array(reads.length);
  let ok = true;
  await Promise.all(
    [...byKey].map(async ([k, idx]) => {
      const got = await st.getObject(k, idx.map((i) => [reads[i][1], reads[i][2]] as [number, number]));
      if (!got) ok = false;
      else idx.forEach((i, j) => (out[i] = got[j]));
    }),
  );
  return ok ? out : null;
}

/**
 * A host-side block cache (the DO: memory LRU + SQLite for sealed days). `sealed` items are keyed by the
 * day, the segment keys, k and the filter set: their block never changes. Open items (parts + tail) are
 * keyed with the log position and the last tail id as well, and are only kept in memory.
 */
export interface BlockCache {
  get(day: number, key: string, segs: string, sealed: boolean): Uint8Array | null;
  put(day: number, key: string, segs: string, sealed: boolean, b: Uint8Array): void;
}

export function fxCacheKey(it: FxItem): { key: string; segs: string; sealed: boolean } {
  const f = it.k + "|" + JSON.stringify(it.filters);
  const segs = it.segs.map((g) => g.k).join(",");
  if (it.open) return { key: `o${it.open.logPos}:${it.open.upTo ?? ""}|${f}`, segs, sealed: false };
  return { key: f, segs, sealed: true };
}

/** fxBlocks through a cache: hits first, the misses computed in one fxBlocks call, then stored. */
export async function cachedBlocks(core: Core, st: Pick<Storage, "getObject">, site: string, items: FxItem[], codec: number, cache: BlockCache | null, yieldEvents = 0): Promise<Uint8Array[] | null> {
  if (!cache) return fxBlocks(core, st, site, items, codec);
  const ks = items.map(fxCacheKey);
  const out: (Uint8Array | null)[] = items.map((it, i) => cache.get(it.day, ks[i].key, ks[i].segs, ks[i].sealed));
  const miss = out.map((b, i) => (b ? -1 : i)).filter((i) => i >= 0);
  // misses in groups of about yieldEvents stored events, yielding to the event loop between groups: in a
  // Durable Object other requests (ingest) run in between, so a long cold view delays them by one group
  // (~50 ms), not by the whole view. Safe: the blocks are of the reader's snapshot (segments are
  // immutable and stay readable through the trash grace; open days carry their own tail records).
  const groups: number[][] = [];
  let cur: number[] = [], ev = 0;
  for (const i of miss) {
    const n = items[i].segs.reduce((a, g) => a + g.n, 0) + (items[i].open?.tail.length ?? 0);
    if (cur.length && yieldEvents > 0 && ev + n > yieldEvents) {
      groups.push(cur);
      cur = [];
      ev = 0;
    }
    cur.push(i);
    ev += n;
  }
  if (cur.length) groups.push(cur);
  for (let gi = 0; gi < groups.length; gi++) {
    if (gi > 0) await new Promise((r) => setTimeout(r, 0));
    const g = groups[gi];
    const got = await fxBlocks(core, st, site, g.map((i) => items[i]), codec);
    if (!got) return null;
    g.forEach((i, j) => {
      out[i] = got[j];
      cache.put(items[i].day, ks[i].key, ks[i].segs, ks[i].sealed, got[j]);
    });
  }
  return out as Uint8Array[];
}
