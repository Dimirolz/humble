// One SQLite-backed Durable Object per site is the single writer. It holds the raw log (group-commit
// rows), the compacted segments, the manifest and the salts, and runs compaction from its alarm. The Worker:
//   POST /api/event   rejects bots and unknown sites with its own core call (no DO request for them),
//                     then one RPC `ingest` to the site's DO, which answers once the event is durable;
//   read endpoints    one RPC per HTTP request and site: the query runs where the data lives.
import { parseOverview, parseList, parseExport, configOf, isDate, localDate, V1Error, type V1Req } from "../../core/v1.ts";
import { DurableObject } from "cloudflare:workers";
import wasm from "../../../core/hbcore.wasm";
import { Core, OP, CoreError } from "../../core/wasm.ts";
import type { Facts } from "../../core/engine.ts";
import { parseRange, parseQueryBody, queryBySite, BadRequest, clientError, denied, privatize, PUBLIC_PATHS } from "../../core/http.ts";
import type { Query } from "../../core/engine.ts";
import type { ServeOpts } from "../../core/serve.ts";
import type { Config } from "../../core/interfaces.ts";
import { SiteLog, AGENT_PARSE_UA, type Drop, type AgentIn } from "../do/sitelog.ts";
import { classifyAgent, namedReason } from "../../core/traffic.ts";
import { asnBot, asnMode, drops, DROP_REASON } from "./bots.ts";
import type { Env } from "./worker.ts";
import { TokenStore, type TokenScope } from "../do/tokens.ts";
import { NoteError, type Audience, type Writer } from "../../core/notes.ts";
import { handleAgent, roleOf } from "./agent.ts";
import { handleNotes } from "./notes.ts";
import { RAW_PATH, RAW_TYPES, type RawFormat } from "../../core/raw.ts";
import { can } from "../../core/scopes.ts";

let corePromise: Promise<Core> | null = null;
const loadCore = () => (corePromise ??= Core.load(wasm as WebAssembly.Module));

export class SiteLogDO extends DurableObject<Env> {
  #sl: SiteLog | null = null;
  #born = Date.now();
  #virtual: boolean;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#virtual = env.TEST_MODE === "1" && env.VIRTUAL_TIME === "1";
  }

  async #log(site?: string): Promise<SiteLog> {
    if (this.#sl) {
      if (site && site !== this.#sl.site) throw new Error(`object of ${this.#sl.site} asked for ${site}`);
      return this.#sl;
    }
    const core = await loadCore();
    const ctx = this.ctx;
    const env = this.env;
    if (this.#sl) return this.#sl;
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID");
    const known = sql.exec("SELECT v FROM meta WHERE k = 'site'").toArray()[0]?.v as string | undefined;
    if (!known && !site) throw new Error("site unknown");
    if (!known) sql.exec("INSERT INTO meta (k, v) VALUES ('site', ?)", site!);
    const s = (known ?? site)!;
    if (site && site !== s) throw new Error(`object of ${s} asked for ${site}`);
    const sl = new SiteLog(core, sql as any, s, doConfig(env), {
      chunk: 1_000_000,
      walRowEvents: 2000,
      walRowBytes: 1_000_000,
      transaction: (fn) => ctx.storage.transactionSync(fn),
    }, { flushMs: +(env.FLUSH_MS ?? "") || 1000, stepGapMs: 1000, virtual: this.#virtual }, {
      nowMs: () => Date.now(),
      setAlarm: (ms) => void ctx.storage.setAlarm(ms),
      timer: (ms, fn) => void setTimeout(fn, ms),
    });
    sl.paused = sl.st.getMeta("paused") === "1";
    sl.prefer = env.FX_PREFER !== "0";
    sl.fxOn = env.FX_QUERY !== "0";
    sl.st.fxcOn = env.FX_CACHE !== "0";
    if (env.FX_CACHE_PER_DAY) sl.st.fxcPerDay = +env.FX_CACHE_PER_DAY;
    if (env.FX_CACHE_MAX_MB) sl.st.fxcMaxBytes = +env.FX_CACHE_MAX_MB * 1048576;
    if (!this.#virtual) sl.alarmAt = await ctx.storage.getAlarm();
    this.#sl = sl;
    return sl;
  }

  async ingest(site: string, f: Facts, tsUs?: number, ds?: Drop[]) {
    const sl = await this.#log(site);
    return { ...(await sl.ingest(f, tsUs, ds)), born: this.#born };
  }

  /** an AI agent's hit (src/core/traffic.ts): counted in the side tables, never in the event log */
  async agent(site: string, f: Facts, a: AgentIn, tsUs?: number, ds?: Drop[]) {
    const sl = await this.#log(site);
    return { ...(await sl.agentIngest(f, a, tsUs, ds)), born: this.#born };
  }

  /** bot drop counters of a Worker isolate that had no accepted event to send them with */
  async drops(site: string, ds: Drop[]) {
    const sl = await this.#log(site);
    sl.dropsNow(ds);
    return { ok: true };
  }

  /** POST /api/query and /api/realtime: computed here (src/core/serve.ts), one DO request per site */
  async query(site: string, qs: Query[], o: Pick<ServeOpts, "useRollups" | "have" | "rt" | "meta">) {
    const sl = await this.#log(site);
    try {
      return await sl.query(site, qs, o);
    } catch (e) {
      // the error class does not survive RPC: say it is the request's fault (400, not 500)
      if ((e instanceof CoreError && !/out of memory/.test(e.message)) || e instanceof V1Error) return { badRequest: e.message };
      throw e;
    }
  }

  /** the escape hatch (src/core/raw.ts): one local day's events as a file, one DO request */
  async raw(site: string, day: string, f: RawFormat, tz: string) {
    const sl = await this.#log(site);
    return sl.raw(site, day, f, tz);
  }

  /** the dashboard API v1 (src/core/v1.ts): one DO request per call */
  async v1(site: string, req: V1Req, tz: string, nowUs: number, aud: Audience = "key") {
    const sl = await this.#log(site);
    try {
      return await sl.v1(site, req, tz, nowUs, aud);
    } catch (e) {
      if (e instanceof CoreError && !/out of memory/.test(e.message)) return { badRequest: e.message };
      throw e;
    }
  }

  /** annotations (src/adapters/do/notes.ts): one DO request per call; a NoteError comes back as {noteError} (no class over RPC) */
  async notes(site: string, op: "list" | "create" | "update" | "delete", a: any, w: Writer | null, aud: Audience = "key") {
    const sl = await this.#log(site);
    sl.acct.requests++;
    sl.acct.other_requests++;
    try {
      const n = sl.notes, now = Date.now();
      if (op === "list") return { annotations: n.list(a.from, a.to, aud) };
      if (!w) throw new Error("notes: a write without a writer");
      if (op === "create") return n.create(a.input, w, now);
      if (op === "update") return { note: n.update(a.id, a.patch, w, now) };
      n.remove(a.id, w);
      return { deleted: true };
    } catch (e) {
      sl.notes.reset();
      if (e instanceof NoteError) return { noteError: { status: e.status, body: e.toJSON() } };
      throw e;
    }
  }

  async compact(site: string, nowUs: number | undefined, steps: number, force: boolean, maintenance: boolean) {
    const sl = await this.#log(site);
    sl.acct.requests++;
    sl.acct.other_requests++;
    const c0 = sl.core.coreMs;
    const r = await sl.compact(nowUs, steps, force, maintenance);
    return { r, meter: { ...sl.st.meter, core_ms: sl.core.coreMs - c0 } };
  }

  /** test mode: replay requests on their own clock (virtual time) */
  async bulk(site: string, items: (Facts & { ts: number })[]) {
    if (this.env.TEST_MODE !== "1") throw new Error("test mode is off");
    const sl = await this.#log(site);
    const n = await sl.bulk(items);
    return n;
  }

  async advance(site: string, tMs: number) {
    if (this.env.TEST_MODE !== "1") throw new Error("test mode is off");
    const sl = await this.#log(site);
    await sl.advanceTo(tMs);
  }

  /** test mode: counters (not a billed request in the accounting); reset starts a new measuring window */
  async stats(site: string, reset = false, gates?: number[]) {
    const sl = await this.#log(site);
    const s = { ...sl.stats(gates), born: this.#born, db_bytes: this.ctx.storage.sql.databaseSize, fxc: sl.st.fxcSize() };
    if (reset) sl.resetStats();
    return s;
  }

  /** test mode: alarms do nothing while paused (keeps a log tail for the differential) */
  async pause(site: string, on: boolean) {
    const sl = await this.#log(site);
    sl.paused = on;
    sl.st.setMeta("paused", on ? "1" : null); // survives eviction (a new instance would compact the tail)
    if (!on) await sl.schedule();
  }

  /** test mode: empties the block cache (SQLite and memory): the next view is a first cold view */
  async fxClear(site: string) {
    if (this.env.TEST_MODE !== "1") throw new Error("test mode is off");
    const sl = await this.#log(site);
    this.ctx.storage.sql.exec("DELETE FROM fxc");
    sl.wake();
  }

  /** test mode: what a hibernation does to the in-memory state (virtual replays call it themselves) */
  async drop(site: string) {
    const sl = await this.#log(site);
    sl.wake();
  }

  // ---------------------------------------------------------------- read tokens (only in the `~install` object)

  #tokens: TokenStore | null = null;
  #tok(): TokenStore {
    const sql = this.ctx.storage.sql;
    const isSite = this.#sl || (sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'meta'").toArray().length && sql.exec("SELECT 1 FROM meta WHERE k = 'site'").toArray().length);
    if (isSite) throw new Error("tokens live in the install object, not in a site's");
    return (this.#tokens ??= new TokenStore(this.ctx.storage.sql as any));
  }
  async tokenCreate(id: string, hash: string, name: string, scope: TokenScope = "read") {
    return this.#tok().create(id, hash, name, Date.now(), scope);
  }
  async tokenCheck(hash: string) {
    return this.#tok().check(hash, Date.now());
  }
  async tokenList() {
    return this.#tok().list();
  }
  async tokenRevoke(id: string) {
    return this.#tok().revoke(id, Date.now());
  }

  async alarm() {
    if (this.#virtual) return;
    const sl = await this.#log();
    const c0 = sl.core.coreMs;
    const st = await sl.alarm();
    console.log(JSON.stringify({ alarm: st.action, events: st.events, core_ms: Math.round((sl.core.coreMs - c0) * 100) / 100, next: sl.alarmAt }));
  }

}

/** a comma-separated var as a list (empty: none) */
export const listVar = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function doConfig(env: Env): Config {
  const sites = (env.SITES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d);
  return {
    sites: sites.length ? sites : null,
    ownerToken: env.DASHBOARD_TOKEN ?? "",
    tz: env.TZ || "UTC",
    publicDashboard: /^(true|1)$/i.test(env.PUBLIC_DASHBOARD ?? ""),
    partEvents: num(env.PART_EVENTS, 2000),
    partAgeUs: num(env.PART_AGE_MIN, 15) * 60e6,
    mergeEvents: num(env.MERGE_EVENTS, 8000),
    mergeFanout: 4,
    codec: num(env.CODEC, 1),
    saltGraceDays: 2,
    testMode: env.TEST_MODE === "1",
    keepParams: listVar(env.URL_PARAMS),
  };
}

/** The site a request is about: ?site=, the first query's site, or the only configured site. */
async function siteOf(req: Request, url: URL, cfg: Config): Promise<string> {
  const raw = RAW_PATH.exec(url.pathname);
  if (raw) {
    try { return decodeURIComponent(raw[1]); } catch { return ""; }
  }
  const q = url.searchParams.get("site");
  if (q) return q;
  if (url.pathname === "/api/query" && req.method === "POST") {
    try {
      const b = (await req.clone().json()) as { site?: string; queries?: { site?: string }[] };
      if (typeof b.site === "string") return b.site;
      if (b.queries?.[0]?.site) return b.queries[0].site;
    } catch {}
  }
  if (url.pathname.startsWith("/api/v1/") && req.method === "POST") {
    try {
      const b = (await req.clone().json()) as { site?: string };
      if (typeof b.site === "string") return b.site;
    } catch {}
  }
  // a zone route per site (blog.example/_a/*): the dashboard opened on a site's own origin shows that site
  if (cfg.sites?.includes(url.hostname)) return url.hostname;
  return cfg.sites?.[0] ?? "";
}

const ZERO_SALT = "00".repeat(16);

/** the site of a tracker body the core rejected as a bot ("" when it has none or it is not allowed) */
function siteOfBody(body: string, sites: string[] | null): string {
  try {
    const d = JSON.parse(body)?.d;
    return typeof d === "string" && d.length <= 300 && (!sites || sites.includes(d)) ? d : "";
  } catch {
    return "";
  }
}
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, range", "access-control-expose-headers": "content-range, x-meter" };
const json = (v: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...cors, ...h } });

/** API request handling (null: not an API path; the caller serves assets). Token-gated answers are `private`. */
export async function handleDo(req: Request, orig: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  return privatize(await routeDo(req, orig, env, ctx), new URL(req.url).pathname);
}

async function routeDo(req: Request, orig: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return null;
  const cfg = doConfig(env);
  const core = await loadCore();
  core.coreMs = 0;
  const ns = env.SITELOG;
  const stub = (site: string) => ns.get(ns.idFromName(site));

  if (path === "/api/event" && req.method === "POST") {
    const body = await req.text();
    if (body.length > 16_384) return json({ error: "too large" }, 413);
    const cf = (orig as any).cf ?? {};
    let ts = Date.now() * 1000;
    let ip = orig.headers.get("cf-connecting-ip") ?? "", country = cf.country ?? "", city = cf.city ?? "";
    if (cfg.testMode) {
      const h = req.headers;
      ts = +(h.get("x-test-time") ?? ts);
      ip = h.get("x-test-ip") ?? ip;
      country = h.get("x-test-country") ?? country;
      city = h.get("x-test-city") ?? city;
    }
    const facts: Facts = { body, ua: req.headers.get("user-agent") ?? "", ip, country, city };
    // an AI agent (a named agentic browser or AI product, a Web Bot Auth signer, the tracker's automation
    // signals) goes to the side tables, never into the event log; it skips the bot rules (agents often run in clouds)
    const ag = classifyAgent({ ua: facts.ua, body, signature: req.headers.get("signature-agent") });
    if (ag) {
      let site = "";
      try {
        site = core.call(OP.ingest, { ...facts, ua: AGENT_PARSE_UA, ts, salt: ZERO_SALT, sites: cfg.sites }).json.site;
      } catch (e) {
        if (!(e instanceof CoreError)) throw e;
        return json({ ok: false, reason: e.message }, 202);
      }
      if (site.startsWith("~")) return json({ ok: false, reason: "BadSite" }, 202);
      try {
        const r = await stub(site).agent(site, facts, { agent: ag.name, via: ag.via } satisfies AgentIn, cfg.testMode ? ts : undefined, drops.take(site));
        return json(cfg.testMode ? { ...r, class: "agent", via: ag.via } : { ok: r.ok }, 202, { "x-meter": JSON.stringify({ core_ms: core.coreMs, do_requests: 1 }) });
      } catch (e: any) {
        console.error("agent ingest failed", e?.message ?? e);
        return json({ ok: false, reason: "unavailable" }, 202);
      }
    }
    // bots and unknown sites stop here (the salt only changes the visitor id, which is discarded)
    let site = "", reason: string | undefined, why = "Bot";
    try {
      site = core.call(OP.ingest, { ...facts, ts, salt: ZERO_SALT, sites: cfg.sites }).json.site;
      // the network: hyperscaler ASNs (BOT_ASN; test mode reads X-Test-ASN, wrangler dev's cf is the dev machine's)
      const asn = cfg.testMode ? +(req.headers.get("x-test-asn") ?? 0) : +(cf.asn ?? 0);
      if (asnBot(asnMode(env.BOT_ASN), asn)) reason = "asn";
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      reason = DROP_REASON[e.message];
      if (!reason) return json({ ok: false, reason: e.message }, 202);
      why = e.message;
      site = siteOfBody(body, cfg.sites); // the core checked the site before the bot rules
    }
    if (site.startsWith("~")) return json({ ok: false, reason: "BadSite" }, 202); // never the install object (no drop counters either)
    // a dropped bot: counted in this isolate's batch (no DO request now); batches that waited long enough go alone
    const nowMs = Date.now();
    if (reason && site) drops.add(site, ts, reason === "asn" ? reason : namedReason(reason, facts.ua), nowMs); // ua/gptbot: a listed bot's name
    for (const s of drops.due(nowMs)) if (s !== site || reason) ctx.waitUntil(stub(s).drops(s, drops.take(s)!).catch(() => {}));
    if (reason) return json({ ok: false, reason: why }, 202);
    try {
      const r = await stub(site).ingest(site, facts, cfg.testMode ? ts : undefined, drops.take(site));
      return json(cfg.testMode ? r : { ok: r.ok }, 202, { "x-meter": JSON.stringify({ core_ms: core.coreMs, do_requests: 1 }) });
    } catch (e: any) {
      // not retried: a reply lost after the WAL write would count the event twice
      console.error("ingest failed", e?.message ?? e);
      return json({ ok: false, reason: "unavailable" }, 202);
    }
  }
  if (path === "/api/health") return json({ ok: true, core: core.call(OP.info, {}).json, testMode: cfg.testMode });

  const agent = await handleAgent(req, url, env, cfg); // MCP, tokens, /api/auth (src/adapters/cloudflare/agent.ts)
  if (agent) return agent;
  // annotations (src/adapters/cloudflare/notes.ts): their own key check (annotate tokens write, public reads see public notes)
  const notes = await handleNotes(req, url, env, cfg, () => siteOf(req, url, cfg), cfg.testMode && url.searchParams.has("now") ? +url.searchParams.get("now")! : Date.now() * 1000);
  if (notes) return notes;
  // the access rule (src/core/http.ts `denied`): public = the v1 aggregates only; checked before any object,
  // cache or storage access. A read token opens the v1 aggregates too, nothing raw.
  const no = denied(req, path, cfg);
  const raw = RAW_PATH.exec(path);
  if (no) {
    // any live token opens the v1 aggregates (read is in every scope); only the raw grant opens the raw day files
    const role = await roleOf(req, env, cfg);
    if (!((PUBLIC_PATHS.has(path) && role && role !== "owner") || (raw && role !== "owner" && can(role, "raw")))) return no;
  }
  const site = await siteOf(req, url, cfg);
  // never wake (or create) an object for a site outside the allow-list: the v1 reads are public on a public dashboard
  if (!site || site.startsWith("~") || (cfg.sites && !cfg.sites.includes(site))) return json({ error: site ? "unknown site" : "site required" }, 400);

  if (path === "/api/compact" && req.method === "POST") {
    const now = cfg.testMode && url.searchParams.has("now") ? +url.searchParams.get("now")! : undefined;
    const n = Math.min(10_000, Math.max(1, +(url.searchParams.get("steps") ?? 1) || 1));
    // no ?site=: every configured site (one DO request each), `more` if any has more
    const sites = url.searchParams.get("site") || !cfg.sites ? [site] : cfg.sites;
    let last: any = null, more = false;
    const meter: Record<string, number> = {};
    for (const s of sites) {
      const x = (await stub(s).compact(s, now, n, url.searchParams.get("force") === "1", url.searchParams.get("maintenance") === "1")) as { r: any; meter: Record<string, number> };
      more ||= !!x.r?.more;
      if (!last || x.r?.action !== "idle") last = x.r;
      for (const [k, v] of Object.entries(x.meter)) meter[k] = (meter[k] ?? 0) + (v as number);
    }
    return json({ ...last, more }, 200, { "x-meter": JSON.stringify(meter) });
  }
  if (cfg.testMode && path.startsWith("/api/test/")) {
    if (path === "/api/test/bulk" && req.method === "POST") {
      const items = (await req.json()) as any[];
      const by = new Map<string, any[]>();
      for (const it of items) {
        let s = "";
        try {
          s = String(JSON.parse(it.body).d ?? "");
        } catch {}
        if (cfg.sites && !cfg.sites.includes(s)) continue;
        (by.get(s) ?? by.set(s, []).get(s)!).push(it);
      }
      let n = 0;
      for (const [s, its] of by) n += await stub(s).bulk(s, its);
      return json({ ok: true, n });
    }
    if (path === "/api/test/advance") {
      await stub(site).advance(site, +url.searchParams.get("t")!);
      return json({ ok: true });
    }
    if (path === "/api/test/stats") {
      const g = url.searchParams.get("gates");
      return json(await stub(site).stats(site, url.searchParams.get("reset") === "1", g ? g.split(",").map(Number) : undefined));
    }
    if (path === "/api/test/pause") {
      await stub(site).pause(site, url.searchParams.get("on") === "1");
      return json({ ok: true });
    }
    if (path === "/api/test/fxclear") {
      await stub(site).fxClear(site);
      return json({ ok: true });
    }
    if (path === "/api/test/drop") {
      await stub(site).drop(site);
      return json({ ok: true });
    }
  }

  if (raw && (req.method === "GET" || req.method === "HEAD")) return rawDay(req, url, raw, site, cfg, stub(site) as any);

  // queries are computed in the site's object (the Worker stays light: parse, forward, answer)
  try {
    // the dashboard API v1 (src/core/v1.ts, docs/API.md): validated here, computed in the DO
    if (path.startsWith("/api/v1/")) {
      const nocache = { "cache-control": "no-store" };
      const clock = (v: number | null) => v ?? Date.now() * 1000;
      if (path === "/api/v1/config" && req.method === "GET") return json(configOf(site, cfg.tz, clock(cfg.testMode && url.searchParams.has("now") ? +url.searchParams.get("now")! : null), cfg.sites), 200, nocache);
      // the sites of this Worker, from its config (no DO request); the first is the default
      if (path === "/api/v1/sites" && req.method === "GET") return json({ sites: (cfg.sites ?? [site]).map((host, i) => ({ host, default: i === 0 })), tz: cfg.tz }, 200, nocache);
      let r: V1Req;
      try {
        if (path === "/api/v1/overview" && req.method === "POST") r = parseOverview(await req.json(), cfg.testMode);
        else if (path === "/api/v1/list" && req.method === "POST") r = parseList(await req.json(), cfg.testMode);
        else if (path === "/api/v1/export" && req.method === "GET") {
          // raw events: not in PUBLIC_PATHS, so `denied` above already asked for the owner token (also on a public dashboard)
          r = parseExport(url.searchParams.get("day"), url.searchParams.get("now"), cfg.testMode);
        } else if (path === "/api/v1/realtime" && req.method === "GET") {
          const n = url.searchParams.get("now");
          r = { kind: "realtime", now: cfg.testMode && n !== null && Number.isFinite(+n) ? +n : null };
        } else return json({ error: "not found" }, 404);
      } catch (e) {
        if (e instanceof V1Error || e instanceof SyntaxError) return json({ error: (e as Error).message }, 400);
        throw e;
      }
      // the overview carries the period's annotations: all of them for any key, public ones without
      const role = r.kind === "overview" ? await roleOf(req, env, cfg) : null;
      const x = (await (stub(site) as any).v1(site, r, cfg.tz, clock(r.now), role ? "key" : "public")) as any;
      if (x.config && can(role, "annotate")) Object.assign(x.config, { can_annotate: true }, role === "owner" ? { can_publish: true } : {});
      if (x.badRequest) throw new BadRequest(x.badRequest);
      if (r.kind === "export") {
        const name = `${site}-${r.day}.ndjson`.replace(/[^\w.-]/g, "_");
        return new Response(x.ndjson, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "x-events": String(x.n), ...cors, ...nocache } });
      }
      if (x.config && cfg.sites) x.config.sites = cfg.sites;
      if (!cfg.testMode) delete x.stats;
      return json(x, 200, { ...nocache, "x-meter": JSON.stringify({ do_requests: 1 }) });
    }
    if (path === "/api/query" && req.method === "POST") {
      const b = parseQueryBody(await req.json().catch(() => null), cfg);
      const t0 = Date.now();
      let n = 0;
      const r = await queryBySite(b, cfg, Date.now() * 1000, async (s, qs, o) => {
        n++;
        const x = (await stub(s).query(s, qs, o)) as any;
        if (x.badRequest) throw new BadRequest(x.badRequest);
        return x;
      });
      return json({ ...r, wall_ms: Date.now() - t0 }, 200, { "cache-control": "no-store", "x-meter": JSON.stringify({ do_requests: n, core_ms: 0 }) });
    }
    if (path === "/api/realtime") {
      let now = Date.now() * 1000;
      if (cfg.testMode && url.searchParams.has("now")) now = +url.searchParams.get("now")!;
      if (!Number.isFinite(now)) throw new BadRequest("bad now");
      const r = (await stub(site).query(site, [], { rt: { now } })) as any;
      if (r.badRequest) throw new BadRequest(r.badRequest);
      return json({ ...r.rt, stats: r.stats }, 200, { "cache-control": "no-store", "x-meter": JSON.stringify({ do_requests: 1 }) });
    }
  } catch (e) {
    const r = clientError(e);
    if (r) return r;
    throw e;
  }

  return json({ error: "not found" }, 404);
}

/**
 * GET|HEAD /api/v1/raw/<site>/<YYYY-MM-DD>.<parquet|ndjson.gz|ndjson>: one local day's events.
 * Owner key or a raw-scope token (checked above). One DO request; Range is honoured on the computed file (the
 * object keeps the last files, so DuckDB's HEAD + range GET + GET compute it once).
 */
async function rawDay(req: Request, url: URL, m: RegExpExecArray, site: string, cfg: Config, obj: { raw(site: string, day: string, f: RawFormat, tz: string): Promise<any> }): Promise<Response> {
  const day = m[2], f = m[3] as RawFormat;
  const now = cfg.testMode && url.searchParams.has("now") ? +url.searchParams.get("now")! : Date.now() * 1000;
  const today = localDate(now, cfg.tz);
  if (!isDate(day)) return json({ error: "bad_day", message: `${day} is not a date.`, hint: "A local date YYYY-MM-DD in the site's time zone." }, 400);
  if (day > today) return json({ error: "future_day", message: `${day} is after today (${today} in ${cfg.tz}).`, hint: "Ask for today or earlier days; a day before the first event is an empty file." }, 400);
  const x = (await obj.raw(site, day, f, cfg.tz)) as { bytes: Uint8Array; n: number; cached: boolean; core_ms: number; wall_ms: number; ms?: Record<string, number> };
  const name = `${site}-${day}.${f}`.replace(/[^\w.-]/g, "_");
  const h: Record<string, string> = { "content-type": RAW_TYPES[f], "content-disposition": `attachment; filename="${name}"`, "accept-ranges": "bytes", "x-events": String(x.n),
    "x-meter": JSON.stringify({ do_requests: 1, do_wall_ms: Math.round(x.wall_ms * 10) / 10, cached: x.cached, ...(x.ms ? { ms: Object.fromEntries(Object.entries(x.ms).map(([k, v]) => [k, Math.round(v)])) } : {}) }), "cache-control": day < today ? "private, max-age=3600" : "private, no-store", ...cors };
  const size = x.bytes.length;
  if (req.method === "HEAD") return new Response(null, { headers: { ...h, "content-length": String(size) } });
  const range = req.headers.get("range");
  if (range) {
    const r = parseRange(range, size);
    if (!r) return new Response(null, { status: 416, headers: { ...h, "content-range": `bytes */${size}` } });
    return new Response(x.bytes.subarray(r[0], r[0] + r[1]) as BodyInit, { status: 206, headers: { ...h, "content-range": `bytes ${r[0]}-${r[0] + r[1] - 1}/${size}` } });
  }
  return new Response(x.bytes as BodyInit, { headers: h });
}
