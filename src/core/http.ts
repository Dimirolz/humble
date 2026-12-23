// The HTTP rules every route shares: who may read what, request validation, error answers.
import type { Query } from "./engine.ts";
import { readQueryBody, type ServeReply } from "./serve.ts";
import { CoreError } from "./wasm.ts";
import { validTz } from "./tz.ts";

/** Access rule. Open to anyone: ingest and health. With PUBLIC_DASHBOARD, also the dashboard's aggregates:
 *  the v1 endpoints but export (fixed grouped answers over whole periods). Everything else needs a key: the
 *  raw day files, arbitrary `/api/query`, `/api/realtime`, compaction and the test routes. A public dashboard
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
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, range", "access-control-expose-headers": "content-range, x-meter" };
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
