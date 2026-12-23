// Filter-set blocks ("FX"): the partial aggregates of one day under one filter set,
// computed where the segments live and cached there.
//
// A filtered dashboard view (country = DE, path = /x, any filter set) needs per day the totals, the day
// series and ten top lists under the filters. Those are sums over the day's visitor-disjoint slices, so
// the core computes them as one small block per (day, filter set, split slot k): own metrics plus a
// list per dashboard dimension, each for the whole UTC day and for its pieces [0, k) and [k, 96) (the
// local midnight; so local-day buckets and partial first/last days need no raw data either).
// The block of a sealed day never changes: its identity is the day's segment keys, the filters and k.
//
// Where it runs: inside the site's Durable Object, which reads the scan columns from its own SQLite and
// caches the blocks of sealed days (memory and the `fxc` table). Open days (parts + log tail, not additive)
// get a block too, computed over the merge of the parts and the tail records up to the reader's position;
// it is kept in memory only, because its identity changes with every new tail record.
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
