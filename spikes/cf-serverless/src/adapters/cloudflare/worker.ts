// The Cloudflare adapter: D1 (log, manifest) + R2 (segment objects) Storage, request.cf geo, the
// per-minute compaction cron, object range reads streamed from R2 through the edge cache, static assets.
import wasm from "../../../core/hbcore.wasm";
import { Core } from "../../core/wasm.ts";
import { Engine } from "../../core/engine.ts";
import { handle, CACHE_PUT, type Platform } from "../../core/http.ts";
import { systemClock, defaultConfig, type Config } from "../../core/interfaces.ts";
import { D1Storage } from "./d1.ts";
import { handleDo, listVar } from "./do.ts";
export { SiteLogDO } from "./do.ts";

export interface Env {
  DB: D1Database; // v0.2 mode; in DO mode only for the one-shot migration (optional)
  SITELOG?: DurableObjectNamespace<import("./do.ts").SiteLogDO>; // DO mode: one object per site
  STORAGE?: string; // "do": DO log mode (no D1); default: v0.2 (D1 + R2)
  FX_CACHE?: string; // DO mode: "0" = no block cache in the DO's SQLite (memory only)
  FX_CACHE_PER_DAY?: string; // DO mode: block cache entries stored per UTC day at most (default 2000)
  FX_CACHE_MAX_MB?: string; // DO mode: block cache size cap (default 200 MB; the daily sweep drops the oldest)
  FX_PREFER?: string; // DO mode: "0" = rollups before blocks for unfiltered days (the plan before the block cache)
  FX_QUERY?: string; // DO mode: "0" = no filter-set blocks in DO queries (rollups and scans)
  OBJECTS?: string; // DO mode: "r2" (variant A, default) or "do" (variant B: segment objects in the DO's SQLite)
  FLUSH_MS?: string; // DO mode: W, at most one group commit per W ms (default 1000)
  VIRTUAL_TIME?: string; // DO mode + TEST_MODE: /api/test/bulk replays on the events' clock (cost measurements)
  BLOBS?: R2Bucket;
  ASSETS: Fetcher;
  DASHBOARD_TOKEN?: string; // secret
  OWNER_TOKEN?: string; // older name, still accepted
  SITES?: string; // comma-separated site ids; empty accepts any
  TZ?: string;
  PUBLIC_DASHBOARD?: string; // "true": the dashboard and read-only stats API need no token
  PREFIX?: string; // stripped from paths when the Worker sits on a zone route (dimailin.com/_a/*)
  LOG_TRIM?: string; // "delete" (default) or "drop"
  TEST_MODE?: string; // "1": X-Test-* headers and /api/test/bulk (never in production)
  LAZY_COMPACT_EVERY?: string;
  COMPACT_ON_QUERY?: string;
  PART_EVENTS?: string; // N (default 2000)
  PART_AGE_MIN?: string; // T in minutes (default 15)
  MERGE_EVENTS?: string; // M (default 8000)
  CODEC?: string; // 0 raw, 1 LZ4 (default)
  EDGE_CACHE?: string; // "0": no Cache API in front of R2
  URL_PARAMS?: string; // URL hygiene: comma-separated query parameters kept in the stored path (default none: only utm_* are read)
  BOT_ASN?: string; // DO mode: "cloud" (default: hyperscaler ASNs are bots), "strict" (+ VPS/hosting ASNs; drops many VPN readers), "off"
}

let corePromise: Promise<Core> | null = null;

function config(env: Env): Config {
  const sites = (env.SITES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d);
  return {
    ...defaultConfig,
    sites: sites.length ? sites : null,
    ownerToken: env.DASHBOARD_TOKEN ?? env.OWNER_TOKEN ?? "",
    tz: env.TZ || "UTC",
    publicDashboard: /^(true|1)$/i.test(env.PUBLIC_DASHBOARD ?? ""),
    partEvents: num(env.PART_EVENTS, defaultConfig.partEvents),
    partAgeUs: num(env.PART_AGE_MIN, defaultConfig.partAgeUs / 60e6) * 60e6,
    mergeEvents: num(env.MERGE_EVENTS, defaultConfig.mergeEvents),
    codec: num(env.CODEC, defaultConfig.codec),
    lazyCompactEvery: num(env.LAZY_COMPACT_EVERY, 0),
    compactOnQuery: env.COMPACT_ON_QUERY === "1",
    testMode: env.TEST_MODE === "1",
    keepParams: listVar(env.URL_PARAMS),
  };
}

async function engineFor(env: Env) {
  corePromise ??= Core.load(wasm as WebAssembly.Module);
  const core = await corePromise;
  core.coreMs = 0;
  const st = new D1Storage(env.DB, {
    trim: env.LOG_TRIM === "drop" ? "drop" : "delete",
    chunk: 1_000_000,
    r2: env.BLOBS,
    dropGraceDays: 2,
    dataClock: env.TEST_MODE === "1",
  });
  return { eng: new Engine(core, st, systemClock, config(env)), st };
}

const filling = new Set<string>(); // objects this isolate is putting into the edge cache

/**
 * GET /api/o/<key> with Range: an edge-cache hit answers any range of a fully cached object; a miss
 * streams the range from R2 (no buffering, ~0 CPU) and, in the background, caches the whole immutable
 * object once. Cache API needs a custom-domain route (no-op on workers.dev).
 */
async function serveObject(env: Env, ctx: ExecutionContext, st: D1Storage, req: Request, key: string, headers: Record<string, string>): Promise<Response> {
  if (!env.BLOBS) {
    // no R2: buffered read from D1 chunk rows
    const b = await st.getObject(key);
    if (!b) return new Response("no such object", { status: 404, headers });
    const range = /^bytes=(\d+)-(\d+)?$/.exec(req.headers.get("range") ?? "");
    if (!range) return new Response(b[0] as BodyInit, { headers });
    const a = +range[1], e = Math.min(range[2] ? +range[2] : b[0].length - 1, b[0].length - 1);
    return new Response(b[0].subarray(a, e + 1) as BodyInit, { status: 206, headers: { ...headers, "content-range": `bytes ${a}-${e}/${b[0].length}` } });
  }
  const useCache = env.EDGE_CACHE !== "0" && typeof caches !== "undefined";
  const ckey = new URL(req.url);
  ckey.search = "";
  if (useCache) {
    const hit = await caches.default.match(new Request(ckey, { headers: req.headers.has("range") ? { range: req.headers.get("range")! } : {} }));
    if (hit) {
      const h = new Headers(hit.headers);
      for (const [k, v] of Object.entries(headers)) if (!h.has(k)) h.set(k, v);
      h.set("x-humble-cache", "hit");
      return new Response(hit.body, { status: hit.status, headers: h });
    }
  }
  const o = await env.BLOBS.get(key, { range: req.headers });
  st.meter.r2_b++;
  if (!o) return new Response("no such object", { status: 404, headers });
  if (useCache && !filling.has(key)) {
    filling.add(key);
    ctx.waitUntil((async () => {
      try {
        const full = await env.BLOBS!.get(key);
        if (full) await caches.default.put(ckey.href, new Response(full.body, { headers: { ...headers, ...CACHE_PUT, "content-length": String(full.size), etag: full.httpEtag } }));
      } finally {
        filling.delete(key);
      }
    })());
  }
  const h: Record<string, string> = { ...headers, etag: o.httpEtag, "x-humble-cache": "miss" };
  const r = (o as any).range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (req.headers.has("range") && r) {
    const off = r.offset ?? (r.suffix !== undefined ? o.size - r.suffix : 0);
    const len = r.length ?? o.size - off;
    h["content-range"] = `bytes ${off}-${off + len - 1}/${o.size}`;
    h["content-length"] = String(len);
    return new Response(o.body, { status: 206, headers: h });
  }
  h["content-length"] = String(o.size);
  return new Response(o.body, { headers: h });
}

/**
 * A request that reached the Worker but is not an API call. Assets built with --prefix (public/_a/...) are
 * normally served before the Worker runs; this covers both layouts: the original path first, then the
 * PREFIX-stripped one (assets built at the root).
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
    if (env.STORAGE === "do") {
      try {
        const r = await handleDo(req, orig, env, ctx);
        if (r) return r;
      } catch (e: any) {
        console.error(e?.stack ?? e);
        return new Response(JSON.stringify({ error: String(e?.message ?? e) }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return assetFallback(env, orig, req);
    }
    const { eng, st } = await engineFor(env);
    const p: Platform = {
      engine: eng,
      facts: (r) => {
        const cf = (orig as any).cf ?? (r as any).cf ?? {};
        return { ip: orig.headers.get("cf-connecting-ip") ?? "", country: cf.country ?? "", city: cf.city ?? "" };
      },
      defer: (x) => ctx.waitUntil(x),
      meter: () => st.meter,
      serveObject: (r, key, headers) => serveObject(env, ctx, st, r, key, headers),
    };
    try {
      const res = await handle(req, p);
      if (res) return res;
    } catch (e: any) {
      console.error(e?.stack ?? e);
      return new Response(JSON.stringify({ error: String(e?.message ?? e) }), { status: 500, headers: { "content-type": "application/json" } });
    }
    return assetFallback(env, orig, req);
  },

  /** every minute: one bounded compaction step (an L0 part, a merge, a split or a seal), then housekeeping */
  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (env.STORAGE === "do") return; // compaction runs from each site's DO alarm (wrangler.do.jsonc has no cron)
    const { eng, st } = await engineFor(env);
    ctx.waitUntil((async () => {
      const step = await eng.tick();
      const m = await eng.maintenance();
      console.log(JSON.stringify({ cron: step, ...m, d1: st.meter, core_ms: eng.core.coreMs }));
    })());
  },
};
