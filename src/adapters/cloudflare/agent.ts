// The agent door on Cloudflare: read-only tokens, the MCP endpoint, the role check.
//   POST /api/mcp             MCP (src/core/mcp.ts); initialize / tools/list / ping never touch a DO
//   GET  /api/auth            {role: "owner" | the token's scope} for the key sent (the installer checks its keys with it)
//   GET  /api/tokens          owner: the tokens (no secrets)
//   POST /api/tokens          owner: {name?, scope?} -> {id, token, scope, ...}; the token is shown only here.
//                             scope: read (default), annotate, raw, or annotate,raw (src/core/scopes.ts)
//   DELETE /api/tokens/<id>   owner: revoke
// Tokens live in the `~install` object's SQLite as SHA-256 hashes (src/adapters/do/tokens.ts). The Worker keeps
// a check result for TOKEN_TTL_MS per isolate, so a revoked token stops working within a minute and an agent's
// burst of calls costs one DO request for the check, not one per call. No new per-pageview request.
import type { Env } from "./worker.ts";
import type { Config } from "../../core/interfaces.ts";
import { handleMcp, type AgentBackend } from "../../core/mcp.ts";
import { localDate, type ListDim, type V1Query } from "../../core/v1.ts";
import { parseScope, SCOPES, storedScope, tokenPrefix, type Role, type Scope } from "../../core/scopes.ts";
import { noteBackend } from "./notes.ts";
import { cut } from "../../core/text.ts";
import { askChannels } from "../../core/channels.ts";
import type { Core } from "../../core/wasm.ts";

export type { Role } from "../../core/scopes.ts";
export const INSTALL_OBJECT = "~install"; // not a hostname: `~` cannot appear in one
const TOKEN_TTL_MS = 60_000;
/** a key's identity: the owner (DASHBOARD_TOKEN), or a live token with its scope (read, annotate, raw, annotate,raw) */
export interface Who { role: Role; name: string; id: string | null }
const cache = new Map<string, { who: Who | null; until: number }>();

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS" };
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

/** owner (the DASHBOARD_TOKEN secret), a live token's scope (src/core/scopes.ts), or null. Tokens cost one DO request per isolate per minute. */
export async function roleOf(req: Request, env: Env, cfg: Config): Promise<Role | null> {
  return (await whoOf(req, env, cfg))?.role ?? null;
}
/** the key's identity (the token's name labels the notes it writes) */
export async function whoOf(req: Request, env: Env, cfg: Config): Promise<Who | null> {
  const k = keyOf(req);
  if (!k) return null;
  if (same(k, cfg.ownerToken)) return { role: "owner", name: "owner", id: null };
  // hb_ro_: read / raw; hb_an_: may annotate. The prefix is a hint only: the stored scope decides.
  if (!/^hb_(ro|an)_[a-z0-9]{8}_[A-Za-z0-9_-]{20,64}$/.test(k)) return null;
  const hash = await sha256(k);
  const c = cache.get(hash);
  if (c && c.until > Date.now()) return c.who;
  const r = (await installStub(env).tokenCheck(hash)) as { id: string; name: string; scope?: string } | null;
  const who: Who | null = r ? { role: storedScope(r.scope), name: r.name, id: r.id } : null;
  if (cache.size > 1000) cache.clear();
  cache.set(hash, { who, until: Date.now() + (who ? TOKEN_TTL_MS : 10_000) });
  return who;
}

function randomId(n: number, alphabet: string): string {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => alphabet[x % alphabet.length]).join("");
}

function backendFor(env: Env, cfg: Config, req: Request, nowUs: () => number, who: Who | null, core: Core): AgentBackend {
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
    list: (site, q: V1Query, dim: ListDim, limit, search, channel, now, ext) => run(site, { kind: "list", q, dim, limit, search, channel, now: null, ...(ext?.agent ? { agent: ext.agent } : {}) }, now),
    realtime: (site, now) => run(site, { kind: "realtime", now: null }, now),
    // annotations: every MCP writer is an agent; the owner key through MCP is an agent with the owner's rights
    notes: (site) => noteBackend(stub(site), site, who ? { by: "agent", author: who.role === "owner" ? "agent" : who.name, owner: who.role === "owner", tokenId: who.id } : null),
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
    channels: askChannels(core),
    apiBase: origin + pre,
  };
}

/** the agent routes (null: not one of them). Runs before the dashboard API's own auth check. */
export async function handleAgent(req: Request, url: URL, env: Env, cfg: Config, core: Core): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/mcp") {
    if (!cfg.sites?.length) return err(500, "no_sites", "This install has no SITES configured.", "Run `node ~/humble/cli/humble.mjs add-site <host>`.");
    // test mode: ?now=µs moves the clock, like the v1 API
    const now = cfg.testMode && url.searchParams.has("now") ? () => +url.searchParams.get("now")! : () => Date.now() * 1000;
    let who: Who | null = null;
    return handleMcp(req, async () => (who = await whoOf(req, env, cfg))?.role ?? null, () => backendFor(env, cfg, req, now, who, core));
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
      let name = "agent", scope: Scope = "read";
      try {
        const b = (await req.json()) as { name?: unknown; scope?: unknown };
        if (typeof b?.name === "string" && b.name.trim()) name = cut(b.name.trim(), 64);
        if (b?.scope !== undefined && b.scope !== null) {
          const s = parseScope(b.scope);
          if (!s) return err(400, "bad_scope", `scope ${JSON.stringify(b.scope)} is not a token scope.`, "read (default) = the aggregates and MCP; annotate = also write private annotations; raw = also the raw event files (per-visit rows). Grants combine: \"annotate,raw\".", [...SCOPES]);
          scope = s;
        }
      } catch {}
      const id = randomId(8, "abcdefghijklmnopqrstuvwxyz0123456789");
      const token = `${tokenPrefix(scope)}${id}_${randomId(32, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")}`;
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
