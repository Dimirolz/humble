// The Cloudflare adapter: D1 (+ optional R2) Storage, request.cf geo, cron compaction, static assets.
import wasm from "../../../core/hbcore.wasm";
import { Core } from "../../core/wasm.ts";
import { Engine } from "../../core/engine.ts";
import { handle, type Platform } from "../../core/http.ts";
import { systemClock, type Config } from "../../core/interfaces.ts";
import { D1Storage } from "./d1.ts";

export interface Env {
  DB: D1Database;
  BLOBS?: R2Bucket;
  ASSETS: Fetcher;
  OWNER_TOKEN: string;
  SITES?: string; // comma-separated site ids; empty accepts any
  BLOB_BACKEND?: string; // "d1" (default) or "r2"
  LOG_TRIM?: string; // "delete" (default) or "drop"
  TEST_MODE?: string; // "1": X-Test-* headers and /api/test/bulk (never in production)
  LAZY_COMPACT_EVERY?: string;
  COMPACT_ON_QUERY?: string;
}

let corePromise: Promise<Core> | null = null;

function config(env: Env): Config {
  const sites = (env.SITES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    sites: sites.length ? sites : null,
    ownerToken: env.OWNER_TOKEN ?? "",
    compactBatch: 20_000,
    lazyCompactEvery: +(env.LAZY_COMPACT_EVERY ?? 0) || 0,
    compactOnQuery: env.COMPACT_ON_QUERY === "1",
    saltGraceDays: 2,
    testMode: env.TEST_MODE === "1",
  };
}

async function engineFor(env: Env) {
  corePromise ??= Core.load(wasm as WebAssembly.Module);
  const core = await corePromise;
  core.coreMs = 0;
  const st = new D1Storage(env.DB, {
    trim: env.LOG_TRIM === "drop" ? "drop" : "delete",
    chunk: 1_000_000,
    r2: env.BLOB_BACKEND === "r2" ? env.BLOBS : undefined,
    dropGraceDays: 2,
    dataClock: env.TEST_MODE === "1",
  });
  return { eng: new Engine(core, st, systemClock, config(env)), st };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { eng, st } = await engineFor(env);
    const p: Platform = {
      engine: eng,
      facts: (r) => {
        const cf = (r as any).cf ?? {};
        return { ip: r.headers.get("cf-connecting-ip") ?? "", country: cf.country ?? "", city: cf.city ?? "" };
      },
      defer: (x) => ctx.waitUntil(x),
      meter: () => st.meter,
    };
    try {
      const res = await handle(req, p);
      if (res) return res;
    } catch (e: any) {
      console.error(e?.stack ?? e);
      return new Response(JSON.stringify({ error: String(e?.message ?? e) }), { status: 500, headers: { "content-type": "application/json" } });
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    const { eng, st } = await engineFor(env);
    ctx.waitUntil((async () => {
      const runs = await eng.compactAll(1); // one bounded run per invocation keeps CPU per invocation flat
      await eng.maintenance();
      console.log(JSON.stringify({ cron: runs, d1: st.meter, core_ms: eng.core.coreMs }));
    })());
  },
};
