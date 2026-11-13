// The agent door on Cloudflare (v0.5): read-only tokens, the MCP endpoint, the role check.
//   POST /api/mcp             MCP (src/core/mcp.ts); initialize / tools/list / ping never touch a DO
//   GET  /api/auth            {role: "owner"|"read"} for the key sent (the installer checks its keys with it)
//   GET  /api/tokens          owner: the read tokens (no secrets)
//   POST /api/tokens          owner: {name?} -> {id, token, ...}; the token is shown only here
//   DELETE /api/tokens/<id>   owner: revoke
// Tokens live in the `~install` object's SQLite as SHA-256 hashes (src/adapters/do/tokens.ts). The Worker keeps
// a check result for TOKEN_TTL_MS per isolate, so a revoked token stops working within a minute and an agent's
// burst of calls costs one DO request for the check, not one per call. No new per-pageview request.
import type { Env } from "./worker.ts";
import type { Config } from "../../core/interfaces.ts";
import { handleMcp, type AgentBackend } from "../../core/mcp.ts";
import { localDate, type ListDim, type V1Query } from "../../core/v1.ts";
import { TOKEN_SCOPES, type TokenScope } from "../do/tokens.ts";

export const INSTALL_OBJECT = "~install"; // not a hostname: `~` cannot appear in one
const TOKEN_TTL_MS = 60_000;
export type Role = "owner" | "read" | "raw";
const cache = new Map<string, { role: "read" | "raw" | null; until: number }>();

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
const err = (status: number, code: string, message: string, hint: string, valid_values?: string[]) => json({ error: code, code, message, hint, ...(valid_values ? { valid_values } : {}) }, status);

/** the key a request carries: Authorization: Bearer, else ?key= / ?token= */
export function keyOf(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const u = new URL(req.url);
  return u.searchParams.get("key") ?? u.searchParams.get("token") ?? "";
}

function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function sha256(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

const installStub = (env: Env) => env.SITELOG!.get(env.SITELOG!.idFromName(INSTALL_OBJECT)) as any;

/** owner (the DASHBOARD_TOKEN secret), read / raw (a live token of that scope), or null. Tokens cost one DO request per isolate per minute. */
export async function roleOf(req: Request, env: Env, cfg: Config): Promise<Role | null> {
  const k = keyOf(req);
  if (!k) return null;
  if (same(k, cfg.ownerToken)) return "owner";
  if (!/^hb_ro_[a-z0-9]{8}_[A-Za-z0-9_-]{20,64}$/.test(k)) return null;
  const hash = await sha256(k);
  const c = cache.get(hash);
  if (c && c.until > Date.now()) return c.role;
  const r = (await installStub(env).tokenCheck(hash)) as { id: string; scope?: string } | null;
  const role = r ? (r.scope === "raw" ? "raw" : "read") : null;
  if (cache.size > 1000) cache.clear();
  cache.set(hash, { role, until: Date.now() + (role ? TOKEN_TTL_MS : 10_000) });
  return role;
}

function randomId(n: number, alphabet: string): string {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => alphabet[x % alphabet.length]).join("");
}

function backendFor(env: Env, cfg: Config, req: Request, nowUs: () => number): AgentBackend {
  const ns = env.SITELOG!;
  const stub = (site: string) => ns.get(ns.idFromName(site)) as any;
  const run = async (site: string, r: unknown, now: number) => {
    const x = await stub(site).v1(site, r, cfg.tz, now);
    if (x?.badRequest) throw new Error(x.badRequest);
    return x;
  };
  const origin = new URL(req.url).origin, pre = env.PREFIX ?? "";
  return {
    sites: cfg.sites ?? [],
    tz: cfg.tz,
    nowUs,
    dashboard: (site) => (new URL(req.url).hostname === site ? `${origin}${pre}/` : `${origin}${pre}/?site=${encodeURIComponent(site)}`),
    overview: (site, q: V1Query, now) => run(site, { kind: "overview", q, rt: false, have: null, now: null }, now),
    list: (site, q: V1Query, dim: ListDim, limit, search, channel, now) => run(site, { kind: "list", q, dim, limit, search, channel, now: null }, now),
    realtime: (site, now) => run(site, { kind: "realtime", now: null }, now),
    query: async (site, qs) => {
      const x = await stub(site).query(site, qs, {});
      if (x?.badRequest) throw new Error(x.badRequest);
      return x.results.map((r: any) => r.rows ?? []);
    },
    // the local date at the start of the first stored UTC day: on or before the first event's (one empty day at worst)
    first: async (site) => {
      const x = await stub(site).query(site, [], { meta: true });
      const d = x?.meta?.firstDay;
      return d === null || d === undefined ? null : localDate(d * 86_400_000_000, cfg.tz);
    },
    apiBase: origin + pre,
  };
}

/** the agent routes (null: not one of them). Runs before the dashboard API's own auth check. */
export async function handleAgent(req: Request, url: URL, env: Env, cfg: Config): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/mcp") {
    if (!cfg.sites?.length) return err(500, "no_sites", "This install has no SITES configured.", "Run `npx humble add-site <host>`.");
    // test mode: ?now=µs moves the clock, like the v1 API
    const now = cfg.testMode && url.searchParams.has("now") ? () => +url.searchParams.get("now")! : () => Date.now() * 1000;
    return handleMcp(req, () => roleOf(req, env, cfg), () => backendFor(env, cfg, req, now));
  }
  if (path === "/api/auth" && req.method === "GET") {
    const role = await roleOf(req, env, cfg);
    return role ? json({ role, sites: cfg.sites ?? [], tz: cfg.tz }) : err(401, "unauthorized", "No valid key.", "Send Authorization: Bearer <owner key or read token>.");
  }
  if (path === "/api/tokens" || path.startsWith("/api/tokens/")) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if ((await roleOf(req, env, cfg)) !== "owner") return err(401, "unauthorized", "Managing tokens needs the owner key.", "Send Authorization: Bearer <owner key> (in .humble/keys.json of the install).");
    const st = installStub(env);
    if (path === "/api/tokens" && req.method === "GET") return json({ tokens: await st.tokenList() });
    if (path === "/api/tokens" && req.method === "POST") {
      let name = "agent", scope: TokenScope = "read";
      try {
        const b = (await req.json()) as { name?: unknown; scope?: unknown };
        if (typeof b?.name === "string" && b.name.trim()) name = b.name.trim().slice(0, 64);
        if (b?.scope !== undefined && b.scope !== null) {
          if (!TOKEN_SCOPES.includes(b.scope as TokenScope)) return err(400, "bad_scope", `scope ${JSON.stringify(b.scope)} is not a token scope.`, "read = aggregates and MCP; raw = those plus the raw event files (more sensitive: per-visit rows).", [...TOKEN_SCOPES]);
          scope = b.scope as TokenScope;
        }
      } catch {}
      const id = randomId(8, "abcdefghijklmnopqrstuvwxyz0123456789");
      const token = `hb_ro_${id}_${randomId(32, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")}`;
      const info = await st.tokenCreate(id, await sha256(token), name, scope);
      return json({ ...info, token }, 201);
    }
    const m = /^\/api\/tokens\/([a-z0-9]{8})$/.exec(path);
    if (m && req.method === "DELETE") {
      const ok = await st.tokenRevoke(m[1]);
      cache.clear(); // this isolate forgets at once; others within TOKEN_TTL_MS
      return ok ? json({ id: m[1], revoked: true }) : err(404, "not_found", `No live token ${m[1]}.`, "GET /api/tokens lists them.");
    }
    return err(405, "method_not_allowed", `${req.method} ${path} is not a token route.`, "GET/POST /api/tokens, DELETE /api/tokens/<id>.");
  }
  return null;
}
