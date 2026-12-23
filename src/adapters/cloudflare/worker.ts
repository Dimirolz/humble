// The Worker: strips PREFIX, hands API calls to handleDo (do.ts) and everything else to the static assets.
import { handleDo } from "./do.ts";
export { SiteLogDO } from "./do.ts";

export interface Env {
  SITELOG: DurableObjectNamespace<import("./do.ts").SiteLogDO>; // one object per site
  ASSETS: Fetcher;
  DASHBOARD_TOKEN?: string; // secret: the owner key
  SITES?: string; // comma-separated site ids; empty accepts any
  TZ?: string; // the time zone of the dashboard's days
  PUBLIC_DASHBOARD?: string; // "true": the dashboard and its aggregates need no key
  PREFIX?: string; // stripped from paths when the Worker sits on a zone route (blog.example/_a/*)
  URL_PARAMS?: string; // comma-separated query parameters kept in the stored path (default none: only utm_* are read)
  BOT_ASN?: string; // "cloud" (default: hits from hyperscaler networks are bots), "strict" (+ VPS/hosting networks; drops many VPN readers), "off"
  // tuning; the defaults fit the Workers Free limits
  FLUSH_MS?: string; // at most one group commit per this many ms (default 1000)
  PART_EVENTS?: string; // compact the log after this many events (default 2000)
  PART_AGE_MIN?: string; // ... or this many minutes (default 15)
  MERGE_EVENTS?: string; // the most events one compaction step writes (default 8000)
  CODEC?: string; // 0 raw, 1 LZ4 (default)
  FX_CACHE?: string; // "0": no block cache in the object's SQLite (memory only)
  FX_CACHE_PER_DAY?: string; // block cache entries stored per UTC day at most (default 2000)
  FX_CACHE_MAX_MB?: string; // block cache size cap (default 200 MB; the daily sweep drops the oldest)
  FX_PREFER?: string; // "0": rollups before blocks for unfiltered days
  FX_QUERY?: string; // "0": no filter-set blocks in queries (rollups and scans)
  // tests only, never in production
  TEST_MODE?: string; // "1": X-Test-* headers and /api/test/*
  VIRTUAL_TIME?: string; // with TEST_MODE: /api/test/bulk replays on the events' clock
}

/**
 * A request that reached the Worker but is not an API call. Assets under public/_a/ are normally served
 * before the Worker runs; this covers both layouts: the original path first, then the PREFIX-stripped one.
 */
async function assetFallback(env: Env, orig: Request, req: Request): Promise<Response> {
  const get = (r: Request) => env.ASSETS.fetch(r.method === "GET" || r.method === "HEAD" ? new Request(r.url, { method: r.method, headers: r.headers }) : r);
  if (orig.url !== req.url) {
    const r = await get(orig);
    if (r.status !== 404) return r;
  }
  return get(req);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const orig = req; // keeps request.cf
    const pre = env.PREFIX ?? "";
    if (pre) {
      const u = new URL(req.url);
      if (u.pathname === pre || u.pathname === "/") return Response.redirect(u.origin + pre + "/" + u.search + u.hash, 301); // relative API paths need the slash; workers.dev root -> the dashboard
      if (u.pathname.startsWith(pre + "/")) {
        u.pathname = u.pathname.slice(pre.length) || "/";
        req = new Request(u, req);
      }
    }
    try {
      const r = await handleDo(req, orig, env, ctx);
      if (r) return r;
    } catch (e: any) {
      console.error(e?.stack ?? e);
      return new Response(JSON.stringify({ error: String(e?.message ?? e) }), { status: 500, headers: { "content-type": "application/json" } });
    }
    return assetFallback(env, orig, req);
  },
};
