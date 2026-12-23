// Annotations on Cloudflare: the REST routes and the MCP backend. Validation and the
// rules are platform-neutral (src/core/notes.ts); the rows live in the site's Durable Object (src/adapters/do/notes.ts).
//   GET    /api/v1/annotations?site=&from=&to=   any key: every note; no key on a public dashboard: public notes only
//   POST   /api/v1/annotations                   owner key or an annotate token: {site?, date, time?, text, url?, visibility?}
//   PATCH  /api/v1/annotations/<id>              the same keys: {site?, date?, time?, text?, url?, visibility?} (null clears url/time)
//   DELETE /api/v1/annotations/<id>?site=        the same keys
// The overview carries the period's notes in the same answer (no extra request on a dashboard load).
// Each edit is one Worker + one DO request; nothing changes per pageview.
import type { Env } from "./worker.ts";
import type { Config } from "../../core/interfaces.ts";
import { localDate } from "../../core/v1.ts";
import { NoteError, parseNote, parsePatch, parseRange, type Audience, type Note, type NoteBackend, type Writer } from "../../core/notes.ts";
import { whoOf } from "./agent.ts";
import { can } from "../../core/scopes.ts";

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
const fail = (e: NoteError) => json(e.toJSON(), e.status);

type Stub = { notes(site: string, op: string, a: unknown, w: Writer | null, aud?: Audience): Promise<any> };
async function call(stub: Stub, site: string, op: "list" | "create" | "update" | "delete", a: unknown, w: Writer | null, aud: Audience = "key") {
  const x = await stub.notes(site, op, a, w, aud);
  if (x?.noteError) throw new NoteError(x.noteError.status, x.noteError.body.code, x.noteError.body.message, x.noteError.body.hint);
  return x;
}

/** the MCP side (src/core/mcp.ts tools annotate / annotations); w null: a key that cannot write */
export function noteBackend(stub: Stub, site: string, w: Writer | null): NoteBackend {
  const need = () => {
    if (!w) throw new NoteError(403, "read_only", "This key cannot annotate.", "Use the owner key or a token with scope annotate.");
    return w;
  };
  return {
    list: async (_s, from, to) => (await call(stub, site, "list", { from, to }, null)).annotations as Note[],
    create: async (_s, input) => call(stub, site, "create", { input }, need()),
    update: async (_s, id, patch) => (await call(stub, site, "update", { id, patch }, need())).note as Note,
    remove: async (_s, id) => void (await call(stub, site, "delete", { id }, need())),
  };
}

/** the REST routes (null: not an annotations path). Runs before the generic access rule: it checks keys itself. */
export async function handleNotes(req: Request, url: URL, env: Env, cfg: Config, siteOf: () => Promise<string>, nowUs: number): Promise<Response | null> {
  const path = url.pathname;
  const m = /^\/api\/v1\/annotations(?:\/(\d{1,12}))?$/.exec(path);
  if (!m) return null;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const who = await whoOf(req, env, cfg);
  const read = req.method === "GET" && !m[1];
  if (!who && !(read && cfg.publicDashboard)) return json({ error: "unauthorized", code: "unauthorized", message: "Annotations need a key.", hint: "Send Authorization: Bearer <owner key, or a token>." }, 401);
  if (!read && !can(who?.role, "annotate"))
    return json({ error: "forbidden", code: "read_only", message: "This key can read but not annotate.", hint: "Use the owner key, or a token with the annotate scope: `node ~/humble-analytics/cli/humble.mjs token create --scope annotate --name <agent>` (or POST /api/tokens {\"scope\": \"annotate\"})." }, 403);
  const b = req.method === "POST" || req.method === "PATCH" ? await body(req).catch((e) => e as NoteError) : null;
  if (b instanceof NoteError) return fail(b);
  const site = b && typeof (b as { site?: unknown }).site === "string" ? (b as { site: string }).site : await siteOf();
  if (!site || site.startsWith("~") || (cfg.sites && !cfg.sites.includes(site))) return json({ error: site ? "unknown site" : "site required" }, 400);
  const stub = env.SITELOG!.get(env.SITELOG!.idFromName(site)) as unknown as Stub;
  const today = localDate(nowUs, cfg.tz);
  // REST writers: the owner key is the owner (the dashboard); a token is an agent named by its token
  const w: Writer | null = who && (who.role === "owner" ? { by: "owner", author: "owner", owner: true, tokenId: null } : { by: "agent", author: who.name, owner: false, tokenId: who.id });
  try {
    if (read) {
      const r = parseRange(url.searchParams.get("from") ?? undefined, url.searchParams.get("to") ?? undefined);
      const x = await call(stub, site, "list", r, null, who ? "key" : "public");
      return json({ site, tz: cfg.tz, ...r, annotations: x.annotations });
    }
    if (!m[1] && req.method === "POST") {
      const x = await call(stub, site, "create", { input: parseNote(b, today) }, w);
      return json({ site, annotation: x.note, ...(x.duplicate ? { duplicate: true } : {}) }, x.duplicate ? 200 : 201);
    }
    const id = m[1] ? +m[1] : 0;
    if (id && req.method === "PATCH") return json({ site, annotation: (await call(stub, site, "update", { id, patch: parsePatch(b, today) }, w)).note });
    if (id && req.method === "DELETE") {
      await call(stub, site, "delete", { id }, w);
      return json({ site, id, deleted: true });
    }
    return json({ error: "method_not_allowed", code: "method_not_allowed", message: `${req.method} ${path} is not an annotations route.`, hint: "GET/POST /api/v1/annotations, PATCH/DELETE /api/v1/annotations/<id>." }, 405);
  } catch (e) {
    if (e instanceof NoteError) return fail(e);
    throw e;
  }
}

async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new NoteError(400, "bad_argument", "The body is not JSON.", "Send a JSON object.");
  }
}
