// HTTP handlers over web-standard Request/Response: shared by every JS target (Workers, Vercel/Netlify
// edge functions, Deno, Bun). The adapter supplies Storage, the request facts (IP, geo) and the clock.
import { classifyAgent } from "./traffic.ts";
import { Engine, type Query, type Facts } from "./engine.ts";
import { frames, readFxBody, readMany, serveFx } from "./fx.ts";
import { serveQueries, readQueryBody, type ServeReply } from "./serve.ts";
import { OP, CoreError } from "./wasm.ts";
import { validTz } from "./tz.ts";
import { DAY_US } from "./interfaces.ts";

export interface Platform {
  engine: Engine;
  /** IP and geo of the request, as the platform knows them (request.cf, x-vercel-ip-country, ...) */
  facts(req: Request): { ip: string; country: string; city: string };
  /** run work after the response (ctx.waitUntil) */
  defer(p: Promise<unknown>): void;
  /** per-request storage counters, if the platform meters them (D1 rows read/written) */
  meter?(): Record<string, number>;
  /**
   * Streams a segment object or a byte range of it without buffering (R2 + edge cache on Workers).
   * Absent: the handler reads the range through Storage.
   */
  serveObject?(req: Request, key: string, headers: Record<string, string>): Promise<Response>;
}

/** Access rule (v0.4.1). Open to anyone: ingest and health. With PUBLIC_DASHBOARD, also the
 *  dashboard's aggregates: the v1 endpoints but export (fixed grouped answers over whole periods; sites is config). Everything else
 *  needs the owner token: objects/parts, bundles, manifests, raw ranges (`/api/read`, `/api/fx`), arbitrary
 *  `/api/query` ops, config, the v0.3 realtime, compaction, migration and the test routes. A public dashboard
 *  must never expose event-level data (paths per visitor, city, browser version). Salts are never served. */
export const PUBLIC_PATHS: ReadonlySet<string> = new Set(["/api/v1/config", "/api/v1/sites", "/api/v1/overview", "/api/v1/list", "/api/v1/realtime"]);
export const OPEN_PATHS: ReadonlySet<string> = new Set(["/api/event", "/api/health"]);

/** null if the request may proceed; otherwise the 401 answer. Checked before any storage or cache lookup. */
export function denied(req: Request, path: string, cfg: { publicDashboard: boolean; ownerToken: string }): Response | null {
  if ((path === "/api/event" && req.method === "POST") || path === "/api/health" || req.method === "OPTIONS") return null;
  if (cfg.publicDashboard && PUBLIC_PATHS.has(path)) return null;
  if (authed(req, cfg.ownerToken)) return null;
  return json({ error: "unauthorized" }, 401, { "cache-control": "no-store" });
}

/** Answers that needed the token must not be stored by shared caches: `public` becomes `private`, and a
 *  response without cache-control gets `private, no-store`. */
export function privatize(r: Response | null, path: string): Response | null {
  if (!r || OPEN_PATHS.has(path) || PUBLIC_PATHS.has(path)) return r;
  const cc = r.headers.get("cache-control");
  const next = !cc ? "private, no-store" : /\bpublic\b/.test(cc) ? cc.replace(/\bpublic\b/, "private") : /\bprivate\b|\bno-store\b/.test(cc) ? null : "private, " + cc;
  if (next === null) return r;
  const h = new Headers(r.headers);
  h.set("cache-control", next);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
export const OBJECT_KEY = /^[^/]{1,300}\/-?\d{1,9}\/[0-9a-f]{32}$/;

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, range", "access-control-expose-headers": "content-range, x-meter" };
/** The Cache API stores nothing marked `private`, so objects go into it as `public` (data-center local, keyed by
 *  the object URL, which reaches the Worker first; looked up only after the token check). `privatize` turns a
 *  cache hit back into `private` on the way out. */
export const CACHE_PUT = { "cache-control": "public, max-age=31536000, immutable" };
export const OBJECT_HEADERS = { "content-type": "application/octet-stream", "cache-control": "private, max-age=31536000, immutable", "accept-ranges": "bytes", ...cors };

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

/** "bytes=a-b" (one range; what the dashboard sends) -> [offset, length] within size */
export function parseRange(h: string | null, size: number): [number, number] | null {
  const m = /^bytes=(\d{1,15})-(\d{1,15})?$/.exec(h ?? "");
  if (!m) return null;
  const a = +m[1];
  const b = m[2] === undefined ? size - 1 : Math.min(+m[2], size - 1);
  return a <= b ? [a, b - a + 1] : null;
}

/** a malformed request: answered with 400, never 500 */
export class BadRequest extends Error {}

/** a site the request may read: given, and in the allow-list when there is one */
export function readSite(site: string | null, sites: string[] | null): string {
  if (!site) throw new BadRequest("site required");
  if (sites && !sites.includes(site)) throw new BadRequest("unknown site");
  return site;
}

/** errors caused by the request (bad JSON, bad query shape, a query the core rejects) -> 400 */
export function clientError(e: unknown): Response | null {
  if (e instanceof BadRequest || e instanceof SyntaxError || (e instanceof CoreError && !/out of memory/.test(e.message)))
    return json({ error: String((e as Error).message) }, 400);
  return null;
}

export async function handle(req: Request, p: Platform): Promise<Response | null> {
  try {
    return privatize(await route(req, p), new URL(req.url).pathname);
  } catch (e) {
    const r = clientError(e);
    if (r) return r;
    throw e;
  }
}

async function route(req: Request, p: Platform): Promise<Response | null> {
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
    // v0.6: AI agents never reach the event log (src/core/traffic.ts). This path (the v0.2 D1 mode, Node hosts)
    // has no agent tables: an agent hit is not stored; the DO mode counts it (src/adapters/cloudflare/do.ts)
    const ag = classifyAgent({ ua: facts.ua, body, signature: req.headers.get("signature-agent") });
    if (ag) return json({ ok: false, reason: "Agent", agent: ag.name }, 202, meterHeaders(p));
    const r = await eng.ingest(facts, ts);
    if (cfg.lazyCompactEvery > 0 && Math.random() * cfg.lazyCompactEvery < 1) p.defer(eng.tick().catch(() => {}));
    return json("rejected" in r ? { ok: false, reason: r.rejected } : { ok: true }, 202, meterHeaders(p));
  }
  if (path === "/api/health") return json({ ok: true, core: eng.core.call(OP.info, {}).json, testMode: cfg.testMode });

  const isObject = path.startsWith("/api/o/");
  const no = denied(req, path, cfg);
  if (no) return no;

  if (isObject && (req.method === "GET" || req.method === "HEAD")) {
    // immutable segment objects by content-hash key; the dashboard reads column chunks with Range
    let key: string;
    try {
      key = decodeURIComponent(path.slice(7));
    } catch {
      return json({ error: "bad key" }, 400);
    }
    if (!OBJECT_KEY.test(key)) return json({ error: "bad key" }, 400);
    if (p.serveObject) return p.serveObject(req, key, OBJECT_HEADERS);
    const whole = await eng.st.getObject(key);
    if (!whole) return json({ error: "no such object" }, 404);
    const b = whole[0];
    if (!req.headers.has("range")) return new Response(b as BodyInit, { headers: { ...OBJECT_HEADERS, ...meterHeaders(p) } });
    const r = parseRange(req.headers.get("range"), b.length);
    if (!r) return new Response(null, { status: 416, headers: { ...cors, "content-range": `bytes */${b.length}` } });
    return new Response(b.subarray(r[0], r[0] + r[1]) as BodyInit, { status: 206, headers: { ...OBJECT_HEADERS, "content-range": `bytes ${r[0]}-${r[0] + r[1] - 1}/${b.length}`, ...meterHeaders(p) } });
  }

  if (path === "/api/config") {
    const sites = cfg.sites ?? [...new Set((await eng.st.getDays(null, Math.floor(eng.clock.nowUs() / DAY_US) - 400, 1e9)).map((r) => r.site))].sort();
    return json({ sites, tz: cfg.tz, testMode: cfg.testMode, publicDashboard: cfg.publicDashboard }, 200, meterHeaders(p));
  }
  if (path === "/api/realtime") {
    // the last 5 minutes from today's newest segments and the log tail; segments outside the window are skipped
    const site = readSite(url.searchParams.get("site"), cfg.sites);
    let now = eng.clock.nowUs();
    if (cfg.testMode && url.searchParams.has("now")) now = +url.searchParams.get("now")!;
    if (!Number.isFinite(now)) throw new BadRequest("bad now");
    const r = await serveQueries(eng.core, eng.st, site, [], { rt: { now } });
    return json({ ...r.rt, stats: r.stats }, 200, { "cache-control": "no-store", ...meterHeaders(p) });
  }
  if (path === "/api/query" && req.method === "POST") {
    const b = parseQueryBody(await req.json().catch(() => null), cfg);
    if (cfg.compactOnQuery) await eng.tick();
    const t0 = Date.now();
    const r = await queryBySite(b, cfg, eng.clock.nowUs(), (site, qs, o) => serveQueries(eng.core, eng.st, site, qs, { ...o, codec: cfg.codec }));
    return json({ ...r, wall_ms: Date.now() - t0 }, 200, { "cache-control": "no-store", ...meterHeaders(p) });
  }
  if (path === "/api/fx" && req.method === "POST") {
    // filter-set blocks of sealed days (src/core/fx.ts), computed next to the data
    const b = readFxBody(await req.json().catch(() => null));
    if (typeof b === "string") throw new BadRequest(b);
    readSite(b.site, cfg.sites);
    const pre = encodeURIComponent(b.site) + "/";
    if (!b.items.every((it) => it.segs.every((k) => k.startsWith(pre)))) throw new BadRequest("segment of another site");
    const blocks = eng.st.fxServe ? await eng.st.fxServe(b.site, b.items) : await serveFx(eng.core, eng.st, b.site, b.items, cfg.codec);
    if (!blocks) return json({ error: "stale manifest" }, 404);
    return new Response(frames(blocks) as BodyInit, { headers: { ...OBJECT_HEADERS, "cache-control": "no-store", ...meterHeaders(p) } });
  }
  if (path === "/api/read" && req.method === "POST") {
    // many ranges of many immutable objects in one request (the dashboard's batched chunk reads)
    const b = (await req.json().catch(() => null)) as { site?: string; reads?: [string, number, number][] } | null;
    if (!b || typeof b.site !== "string" || !Array.isArray(b.reads) || b.reads.length > 20_000) throw new BadRequest("body: {site, reads: [[key, offset, length]]}");
    readSite(b.site, cfg.sites);
    const pre = encodeURIComponent(b.site) + "/";
    let total = 0;
    for (const r of b.reads) {
      if (!Array.isArray(r) || typeof r[0] !== "string" || !r[0].startsWith(pre) || !OBJECT_KEY.test(r[0]) || !Number.isInteger(r[1]) || !Number.isInteger(r[2]) || r[1] < 0 || r[2] < 0) throw new BadRequest("bad read");
      total += r[2];
    }
    if (total > 64 << 20) throw new BadRequest("reads: at most 64 MB");
    const got = await readMany(eng.st, b.reads);
    if (!got) return json({ error: "no such object or range" }, 404);
    return new Response(frames(got) as BodyInit, { headers: { ...OBJECT_HEADERS, "cache-control": "no-store", ...meterHeaders(p) } });
  }
  if (path === "/api/bundle") {
    // the browser's sync: day rows of [from, to] written after state version `since` (all if 0), and
    // the site's log tail, from one snapshot. Rows are small (segment directories); chunks come from /api/o/.
    const site = readSite(url.searchParams.get("site"), cfg.sites);
    const from = +(url.searchParams.get("from") ?? -1e9) | 0;
    const to = +(url.searchParams.get("to") ?? 1e9) | 0;
    const since = +(url.searchParams.get("since") ?? 0) || 0;
    // after: the client holds the tail up to this log id; it gets only newer records plus logPos, and
    // drops what it holds up to logPos (now in segments). Targets without numeric log ids send it all.
    const after = +(url.searchParams.get("after") ?? 0) || 0;
    const s = await eng.st.snapshot(site, from, to, since, after);
    const logPos = s.state?.body.logPos ?? null;
    const delta = typeof logPos === "number" || logPos === null;
    const cap = +(url.searchParams.get("tail_cap") ?? 0) || Infinity;
    const tail = s.tail.slice(-Math.min(s.tail.length, cap));
    return json({
      version: s.state?.version ?? 0, rows: s.rows, logPos: delta ? (logPos ?? 0) : null,
      tail: tail.map((r) => b64(enc(r.day, r.data))), tailIds: delta ? tail.map((r) => r.id ?? 0) : null,
      tailCapped: s.tail.length > cap, tz: cfg.tz, now: eng.clock.nowUs(),
    }, 200, { "cache-control": "no-store", ...meterHeaders(p) });
  }
  if (path === "/api/manifest") {
    const site = url.searchParams.get("site");
    if (site) readSite(site, cfg.sites);
    const s = await eng.state();
    return json({ state: s, days: await eng.st.getDays(site, -1e9, 1e9) }, 200, meterHeaders(p));
  }
  if (path === "/api/compact" && req.method === "POST") {
    // one bounded step (what one cron invocation does); test mode may pass the clock
    let now = eng.clock.nowUs();
    if (cfg.testMode && url.searchParams.has("now")) now = +url.searchParams.get("now")!;
    const n = Math.min(10_000, Math.max(1, +(url.searchParams.get("steps") ?? 1) || 1));
    const force = url.searchParams.get("force") === "1";
    if (url.searchParams.get("maintenance") === "1") return json(await eng.maintenance(true), 200, meterHeaders(p));
    const runs = await eng.compactAll(n, now, force);
    return json({ ...runs[runs.length - 1], runs: runs.length > 1 ? runs.length : undefined }, 200, meterHeaders(p));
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
export function enc(day: number, data: Uint8Array): Uint8Array {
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

type QueryBody = Exclude<ReturnType<typeof readQueryBody>, string>;

/** POST /api/query body, validated: shape, sites (allow-list), time zones (400 on any problem) */
export function parseQueryBody(raw: unknown, cfg: { sites: string[] | null }): QueryBody & { site: string } {
  const b = readQueryBody(raw);
  if (typeof b === "string") throw new BadRequest(b);
  for (const q of b.queries) readSite(q.site, cfg.sites);
  for (const q of b.queries) if (q.tz && !validTz(q.tz)) throw new BadRequest(`bad tz ${q.tz}`);
  const site = readSite(b.site ?? b.queries[0]?.site ?? null, cfg.sites);
  return { ...b, site };
}

/**
 * Runs a query body site by site (one call each: in DO mode one DO request per site); realtime and meta
 * for the body's site. Results in query order: {id, etag, rows} or {id, etag, same: true}.
 */
export async function queryBySite(b: QueryBody & { site: string }, cfg: { testMode: boolean }, nowUs: number, run: (site: string, qs: Query[], o: { useRollups?: boolean; have?: (string | null)[]; rt?: { now: number }; meta?: boolean }) => Promise<ServeReply>) {
  const bySite = new Map<string, number[]>();
  b.queries.forEach((q, i) => (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(i));
  if (!bySite.has(b.site) && (b.rt || b.meta)) bySite.set(b.site, []);
  const rtNow = b.rt ? (cfg.testMode && typeof b.rt === "object" && Number.isFinite(b.rt.now) ? b.rt.now! : nowUs) : null;
  const results: any[] = new Array(b.queries.length);
  const stats: any[] = [];
  let rt: ServeReply["rt"], meta: ServeReply["meta"];
  await Promise.all([...bySite].map(async ([site, idx]) => {
    const own = site === b.site;
    const r = await run(site, idx.map((i) => b.queries[i]), { useRollups: b.use_rollups, have: b.have ? idx.map((i) => b.have![i]) : undefined, rt: own && rtNow !== null ? { now: rtNow } : undefined, meta: own && b.meta });
    idx.forEach((i, j) => (results[i] = r.results[j]));
    if (r.stats) stats.push(r.stats);
    if (own) ({ rt, meta } = r);
  }));
  return { results, stats, rt, meta };
}
