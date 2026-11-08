// HTTP handlers over web-standard Request/Response: shared by every JS target (Workers, Vercel/Netlify
// edge functions, Deno, Bun). The adapter supplies Storage, the request facts (IP, geo) and the clock.
import { Engine, runQueries, storageSource, type Query, type Facts } from "./engine.ts";
import { frame, OP } from "./wasm.ts";
import { validTz } from "./tz.ts";

export interface Platform {
  engine: Engine;
  /** IP and geo of the request, as the platform knows them (request.cf, x-vercel-ip-country, ...) */
  facts(req: Request): { ip: string; country: string; city: string };
  /** run work after the response (ctx.waitUntil) */
  defer(p: Promise<unknown>): void;
  /** per-request storage counters, if the platform meters them (D1 rows read/written) */
  meter?(): Record<string, number>;
}

/** read-only stats endpoints: open without a token when the dashboard is public. Everything else that
 *  needs auth (compaction, test bulk ingest) still requires DASHBOARD_TOKEN. Salts are never served. */
const READ_ONLY = new Set(["/api/config", "/api/realtime", "/api/query", "/api/bundle", "/api/manifest", "/api/blob", "/api/tail"]);
const MAX_RANGES = 512;
const MAX_RANGE_BYTES = 64 << 20;

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type" };

function json(v: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...cors, ...extra } });
}

function authed(req: Request, token: string): boolean {
  if (!token) return false;
  const h = req.headers.get("authorization") ?? "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : new URL(req.url).searchParams.get("token") ?? "";
  if (t.length !== token.length) return false;
  let d = 0;
  for (let i = 0; i < t.length; i++) d |= t.charCodeAt(i) ^ token.charCodeAt(i);
  return d === 0;
}

function meterHeaders(p: Platform): Record<string, string> {
  const m = p.meter?.();
  return m ? { "x-meter": JSON.stringify({ ...m, core_ms: Math.round(p.engine.core.coreMs * 100) / 100 }) } : {};
}

export async function handle(req: Request, p: Platform): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  const eng = p.engine;
  const cfg = eng.cfg;
  if (!path.startsWith("/api/")) return null;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET, POST, OPTIONS" } });

  if (path === "/api/event" && req.method === "POST") {
    const body = await req.text();
    if (body.length > 16_384) return json({ error: "too large" }, 413);
    const f = p.facts(req);
    let ts = eng.clock.nowUs();
    let { ip, country, city } = f;
    if (cfg.testMode) {
      const h = req.headers;
      ts = +(h.get("x-test-time") ?? ts);
      ip = h.get("x-test-ip") ?? ip;
      country = h.get("x-test-country") ?? country;
      city = h.get("x-test-city") ?? city;
    }
    const facts: Facts = { body, ua: req.headers.get("user-agent") ?? "", ip, country, city };
    const r = await eng.ingest(facts, ts);
    if (cfg.lazyCompactEvery > 0 && Math.random() * cfg.lazyCompactEvery < 1) p.defer(eng.compact().catch(() => {}));
    return json("rejected" in r ? { ok: false, reason: r.rejected } : { ok: true }, 202, meterHeaders(p));
  }
  if (path === "/api/health") return json({ ok: true, core: eng.core.call(OP.info, {}).json, testMode: cfg.testMode });

  if (!(cfg.publicDashboard && READ_ONLY.has(path)) && !authed(req, cfg.ownerToken)) return json({ error: "unauthorized" }, 401);

  if (path === "/api/config") {
    const m = (await eng.manifest()).body;
    return json({ sites: cfg.sites ?? Object.keys(m.sites), tz: cfg.tz, testMode: cfg.testMode, publicDashboard: cfg.publicDashboard }, 200, meterHeaders(p));
  }
  if (path === "/api/realtime") {
    // the last 5 minutes: almost always only the uncompacted tail, plus today's blob right after a cron run
    const site = url.searchParams.get("site") ?? "";
    let now = eng.clock.nowUs();
    if (cfg.testMode && url.searchParams.has("now")) now = +url.searchParams.get("now")!;
    const base = { site, from: now - 300_000_000, to: now + 60_000_000, tz: "UTC" };
    const r = await runQueries(eng.core, storageSource(eng.st), [
      { ...base, id: "totals" },
      { ...base, id: "pages", group_by: "path", limit: 5 },
    ], { useRollups: true });
    return json({ totals: r.results[0].rows[0], pages: r.results[1].rows, now }, 200, { "cache-control": "no-store", ...meterHeaders(p) });
  }
  if (path === "/api/query" && req.method === "POST") {
    const { queries, use_rollups } = (await req.json()) as { queries: Query[]; use_rollups?: boolean };
    for (const q of queries) if (q.tz && !validTz(q.tz)) return json({ error: `bad tz ${q.tz}` }, 400);
    if (cfg.compactOnQuery) await eng.compact();
    const t0 = Date.now();
    const bySite = new Map<string, Query[]>();
    for (const q of queries) (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(q);
    const results: any[] = new Array(queries.length);
    const stats: any[] = [];
    for (const [, qs] of bySite) {
      const r = await runQueries(eng.core, storageSource(eng.st), qs, { useRollups: use_rollups });
      stats.push(r.stats);
      r.results.forEach((x, i) => (results[queries.indexOf(qs[i])] = x));
    }
    return json({ results, stats, wall_ms: Date.now() - t0 }, 200, meterHeaders(p));
  }
  if (path === "/api/bundle") {
    // one round trip for the browser: the site's manifest and (unless eventual=1) the uncompacted tail
    const site = url.searchParams.get("site") ?? "";
    const m = (await eng.manifest()).body;
    const one = { v: m.v, logPos: m.logPos, sites: m.sites[site] ? { [site]: m.sites[site] } : {} };
    let tail: string[] = [];
    let tailCapped = false;
    if (url.searchParams.get("eventual") !== "1") {
      const recs = await storageSource(eng.st).tail(site, m.logPos);
      const cap = +(url.searchParams.get("tail_cap") ?? 0) || Infinity;
      tailCapped = recs.length > cap;
      tail = recs.slice(-Math.min(recs.length, cap)).map((r) => b64(enc(r.day, r.data)));
    }
    return json({ manifest: one, sites: Object.keys(m.sites), tz: cfg.tz, tail, tailCapped }, 200, { "cache-control": "no-store", ...meterHeaders(p) });
  }
  if (path === "/api/manifest") return json((await eng.manifest()).body, 200, meterHeaders(p));
  if (path === "/api/blob") {
    // ?k=KEY&r=off-len,off-len  -> the ranges concatenated; immutable, so cacheable forever
    const k = url.searchParams.get("k") ?? "";
    const parts0 = (url.searchParams.get("r") ?? "").split(",").filter(Boolean);
    if (parts0.some((x) => !/^\d{1,15}-\d{1,9}$/.test(x))) return json({ error: "bad ranges" }, 400);
    const rs = parts0.map((x) => x.split("-").map(Number) as [number, number]);
    // bounded: the chunk loop in storage is linear in the range, and the endpoint may be public
    if (rs.length > MAX_RANGES || rs.some(([o, l]) => !Number.isSafeInteger(o) || !Number.isSafeInteger(l) || o < 0 || l < 0 || l > MAX_RANGE_BYTES))
      return json({ error: "bad ranges" }, 400);
    const parts = await eng.st.getBlob(k, rs.length ? rs : undefined);
    if (!parts) return json({ error: "no such blob" }, 404);
    let n = 0;
    for (const x of parts) n += x.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const x of parts) {
      out.set(x, o);
      o += x.length;
    }
    return new Response(out as BodyInit, { headers: { "content-type": "application/octet-stream", "cache-control": "private, max-age=31536000, immutable", ...cors, ...meterHeaders(p) } });
  }
  if (path === "/api/tail") {
    const site = url.searchParams.get("site") ?? "";
    const m = await eng.manifest();
    const recs = await storageSource(eng.st).tail(site, m.body.logPos);
    return new Response(frame(recs.map((r) => enc(r.day, r.data))) as BodyInit, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store", ...cors, ...meterHeaders(p) } });
  }
  if (path === "/api/compact" && req.method === "POST") {
    const runs = await eng.compactAll(1);
    const last = runs[runs.length - 1];
    return json({ ...last, runs }, 200, meterHeaders(p));
  }
  if (path === "/api/test/bulk" && req.method === "POST") {
    if (!cfg.testMode) return json({ error: "test mode is off" }, 403);
    const items = (await req.json()) as any[];
    const n = await eng.ingestMany(items);
    return json({ ok: true, n }, 200, meterHeaders(p));
  }
  return json({ error: "not found" }, 404);
}

/** tail record on the wire: i32 day, then the event bytes */
function enc(day: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setInt32(0, day, true);
  out.set(data, 4);
  return out;
}

function b64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}
