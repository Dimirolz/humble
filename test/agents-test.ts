// v0.6 AI agents on the DO's logic over node:sqlite: agent hits go to the side tables and never
// to the event log; the overview's `agents` block (period, previous, top agents, top pages, a path filter, other
// filters -> null); list dims agent / agent_page / agent_event with `agent` and search; visitors per UTC day;
// 15-minute slots in a :45 zone; rows written coalesced; kept across a wake; the bulk replay's classification;
// the API v1 parser and the MCP tools on top.
//   node --experimental-transform-types scripts/agents-test.ts     exit 0 = all checks pass
import { readFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog, visitorHash } from "../src/adapters/do/sitelog.ts";
import { parseList, V1Error, localMidnight } from "../src/core/v1.ts";
import { callTool, type AgentBackend } from "../src/core/mcp.ts";
import { NodeSql } from "./node-sql.ts";

process.removeAllListeners("warning");
const core = await Core.load(new WebAssembly.Module(readFileSync(new URL("../core/hbcore.wasm", import.meta.url))));
let fails = 0, n = 0;
const ok = (c: boolean, what: string, got?: unknown) => {
  n++;
  if (!c) {
    fails++;
    console.error("FAIL", what, got === undefined ? "" : JSON.stringify(got));
  }
};

const SITE = "blog.example";
const TZ = "Asia/Kathmandu"; // +05:45
let nowMs = Date.UTC(2026, 10, 13, 9, 0);
const timers: (() => void)[] = [];
const make = (sql: NodeSql, flushMs = 0) => new SiteLog(core, sql, SITE, { ...defaultConfig, testMode: true, keepParams: ["page"] },
  { chunk: 1 << 20, walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => sql.transaction(fn) },
  { flushMs, stepGapMs: 1000, virtual: false }, { nowMs: () => nowMs, setAlarm: () => {}, timer: (_ms, fn) => void timers.push(fn) });
const sql = new NodeSql();
const sl = make(sql);
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const human = (u: string, ip: string, tsMs = nowMs) => sl.ingest({ body: JSON.stringify({ d: SITE, u, s: "desktop" }), ua: UA, ip, country: "NP", city: "" }, tsMs * 1000);
const agent = (name: string, u: string, ip: string, extra: Record<string, unknown> = {}, tsMs = nowMs, s = sl) =>
  s.agentIngest({ body: JSON.stringify({ d: SITE, u, s: "desktop", ...extra }), ua: UA + " " + name, ip, country: "US", city: "" }, { agent: name, via: "ua" }, tsMs * 1000);
const ov = (filters: any[] = [], period: any = "7d", have: string | null = null) => sl.v1(SITE, { kind: "overview", q: { period, filters }, rt: false, have, now: null }, TZ, nowMs * 1000);
const list = (dim: any, extra: Record<string, unknown> = {}, filters: any[] = []) => sl.v1(SITE, { kind: "list", q: { period: "7d", filters }, dim, limit: 10, search: "", now: null, ...extra } as any, TZ, nowMs * 1000);
const logRows = () => sql.exec("SELECT count(*) AS c FROM wal").toArray()[0].c as number;

// ---- humans and agents on the same pages
await human("https://blog.example/post/", "10.0.0.1");
await human("https://blog.example/post", "10.0.0.2");
const before = await ov();
const wal0 = logRows();
ok((await agent("chatgpt", "https://blog.example/post/", "20.0.0.1", { t: "A post" })).ok === true, "agent hit accepted");
await agent("chatgpt", "https://blog.example/pricing?page=2&utm_source=x", "20.0.0.1");
await agent("chatgpt", "https://blog.example/pricing", "20.0.0.1", { n: "Signup", p: { plan: "pro" } });
await agent("webdriver", "https://blog.example/post", "20.0.0.2");
await agent("webdriver", "https://blog.example/post", "20.0.0.3");
ok(logRows() === wal0, "agent hits never reach the event log (WAL)", { wal0, now: logRows() });
let o = await ov();
ok(JSON.stringify(o.totals) === JSON.stringify(before.totals) && JSON.stringify(o.lists.path.rows.map(({ title, ...r }: any) => r)) === JSON.stringify(before.lists.path.rows) /* a title is page metadata, shared */, "human totals and lists unchanged by agents", { before: [before.totals, before.lists?.path], after: [o.totals, o.lists?.path] });
const g = o.agents;
ok(g.hits === 4 && g.events === 1 && g.visitors === 3, "agents: page views, events, visitors (distinct per agent and day)", g);
ok(g.top[0].key === "chatgpt" && g.top[0].name === "ChatGPT" && g.top[0].hits === 2 && g.top[0].events === 1 && g.top[0].visitors === 1, "top agent row", g.top);
ok(g.top[1].key === "webdriver" && g.top[1].hits === 2 && g.top[1].visitors === 2 && g.top[1].name === "Automated browser (WebDriver)", "signal agent row", g.top[1]);
ok(g.pages[0].key === "/post" && g.pages[0].hits === 3 && g.pages[0].agents === 2 && g.pages[0].title === "A post", "top page: path hygiene, hits, agents, title", g.pages);
ok(g.pages.some((p: any) => p.key === "/pricing?page=2"), "allow-listed query parameter kept, utm dropped", g.pages);
ok(g.agents_total === 2 && g.pages_total === 2 && g.prev.hits === 0, "totals of distinct agents and pages; empty previous", g);
// the etag: agents ride outside it (like dropped)
const o2 = await ov([], "7d", o.etag);
await agent("chatgpt", "https://blog.example/post", "20.0.0.9");
const o3 = await ov([], "7d", o.etag);
ok(o2.same === true && o3.same === true && o3.agents.hits === 5, "a `same` answer carries fresh agents", { same: o3.same, hits: o3.agents?.hits });
// a path filter cuts the agents to that page (no visitors); another filter: null
const op = await ov([{ dim: "path", value: "/post" }]);
ok(op.agents.hits === 4 && op.agents.visitors === null && op.agents.path === "/post" && op.agents.top[0].key === "webdriver" || op.agents.top[0].hits === 2, "path filter", op.agents);
ok((await ov([{ dim: "country", value: "NP" }])).agents === null, "other filters: agents null");
// previous period: yesterday's hit is today's prev
await agent("devin", "https://blog.example/post", "20.0.0.4", {}, nowMs - 86_400_000 - 3_600_000);
const ot = await ov([], "today");
ok(ot.agents.prev.hits === 1 && ot.agents.top.every((r: any) => r.key !== "devin"), "previous range", ot.agents);

// ---- lists
let l = await list("agent");
ok(l.total === 3 && l.rows[0].key === "chatgpt" && l.rows[0].hits === 3 && l.rows.find((r: any) => r.key === "devin")?.hits === 1, "list agent", l);
l = await list("agent_page", { agent: "chatgpt" });
ok(l.total === 2 && l.rows[0].key === "/post" && l.rows[0].hits === 2, "list agent_page of one agent", l);
l = await list("agent_event");
ok(l.total === 1 && l.rows[0].key === "Signup" && l.rows[0].hits === 1, "list agent_event", l);
l = await list("agent", { search: "web" });
ok(l.total === 1 && l.rows[0].key === "webdriver", "list search by id or name", l);
l = await list("agent_page", {}, [{ dim: "path", value: "/pricing?page=2" }]);
ok(l.total === 1 && l.rows[0].hits === 1, "list agent_page with a path filter", l);
let threw = "";
try { parseList({ dim: "agent", period: "7d", filters: [{ dim: "country", value: "DE" }] }, false); } catch (e) { threw = e instanceof V1Error ? e.message : "other"; }
ok(/path filter only/.test(threw), "parser: agent lists refuse other filters", threw);
threw = "";
try { parseList({ dim: "path", agent: "x", period: "7d" }, false); } catch (e) { threw = e instanceof V1Error ? "v1" : "other"; }
ok(threw === "v1", "parser: agent only with agent dims");
ok(parseList({ dim: "agent_page", agent: "chatgpt", period: "7d" }, false).agent === "chatgpt", "parser: agent passed through");

// ---- a :45 zone's local midnight: hits 10 minutes before and after it land on their own days
const mid = localMidnight("2026-11-13", TZ) / 1000; // 2026-11-12 18:15 UTC
await agent("manus", "https://blog.example/a", "20.0.1.1", {}, mid - 10 * 60_000);
await agent("manus", "https://blog.example/a", "20.0.1.1", {}, mid + 5 * 60_000);
const td = await ov([], "today");
ok(td.agents.top.find((r: any) => r.key === "manus")?.hits === 1, "a :45 zone: only the hit after local midnight is today's", td.agents.top);

// ---- side rows: written once per flush window, kept across a wake
const sql2 = new NodeSql();
const s2 = make(sql2, 1000);
nowMs += 5000;
for (let i = 0; i < 20; i++) await agent("chatgpt", "https://blog.example/x", "30.0.0." + (i % 3), {}, nowMs, s2);
const rowsNow = sql2.exec("SELECT count(*) AS c FROM agents").toArray()[0].c;
// a read before the timer: it writes the pending rows first (every acknowledged hit is in the answer)
const early = await s2.v1(SITE, { kind: "overview", q: { period: "7d", filters: [] }, rt: false, have: null, now: null }, TZ, nowMs * 1000);
ok(early.agents.hits === 20, "an overview before the timer sees all 20 hits", early.agents.hits);
ok(timers.length === 1 && rowsNow === 1, "20 hits in one window: the first written now, the rest by one timer", { timers: timers.length, rowsNow });
timers.splice(0).forEach((f) => f());
ok(sql2.exec("SELECT sum(n) AS n FROM agents").toArray()[0].n === 20 && sql2.exec("SELECT count(*) AS c FROM agent_v").toArray()[0].c === 3, "the timer writes the rest: one upsert, 3 visitors", sql2.exec("SELECT * FROM agents").toArray());
s2.wake();
const ow = await s2.v1(SITE, { kind: "overview", q: { period: "7d", filters: [] }, rt: false, have: null, now: null }, TZ, nowMs * 1000);
ok(ow.agents.hits === 20 && ow.agents.visitors === 3, "agents kept across a wake", ow.agents);
await agent("chatgpt", "https://blog.example/x", "30.0.0.1", {}, nowMs, s2); // a known visitor after a wake: no second row
timers.splice(0).forEach((f) => f());
ok(sql2.exec("SELECT count(*) AS c FROM agent_v").toArray()[0].c === 3, "a known visitor after a wake is not counted twice");
// bad input
ok((await s2.agentIngest({ body: "{", ua: UA, ip: "1", country: "", city: "" }, { agent: "chatgpt", via: "ua" }, nowMs * 1000)).ok === false, "bad payload refused");
ok((await s2.agentIngest({ body: JSON.stringify({ d: SITE, u: "https://blog.example/", s: "desktop" }), ua: UA, ip: "1", country: "", city: "" }, { agent: "Bad Name!", via: "ua" }, nowMs * 1000)).ok === false, "bad agent id refused");
ok((await s2.agentIngest({ body: JSON.stringify({ d: "other.example", u: "https://other.example/", s: "desktop" }), ua: UA, ip: "1", country: "", city: "" }, { agent: "chatgpt", via: "ua" }, nowMs * 1000)).ok === true, "site check is the Worker's (allow-list null here)");
// the visitor hash: salted per day, 16 hex chars
const h1 = await visitorHash("a".repeat(32), SITE, "1.1.1.1", UA), h2 = await visitorHash("b".repeat(32), SITE, "1.1.1.1", UA);
ok(/^[0-9a-f]{16}$/.test(h1) && h1 !== h2, "visitor hash: 64 bits, salt-dependent");
// sweep: rows 400+ days older than the newest go
sql2.exec("INSERT INTO agents (slot, agent, kind, key, n) VALUES (1, 'old', 0, '/', 1)");
sql2.exec("INSERT INTO agents (slot, agent, kind, key, n) SELECT max(slot) - 399 * 96, 'recent', 0, '/', 1 FROM agents");
s2.st.sweepAgents(400 * 96);
ok(!sql2.exec("SELECT 1 FROM agents WHERE agent = 'old'").toArray().length, "old agent rows swept");
ok(sql2.exec("SELECT 1 FROM agents WHERE agent = 'recent'").toArray().length === 1, "rows inside the 400 days kept");

// ---- the bulk replay (test mode) classifies like the Worker
const sql3 = new NodeSql();
const s3 = new SiteLog(core, sql3, SITE, { ...defaultConfig, testMode: true }, { chunk: 1 << 20, walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => sql3.transaction(fn) },
  { flushMs: 1000, stepGapMs: 1000, virtual: true }, { nowMs: () => nowMs, setAlarm: () => {}, timer: () => {} });
const ts = nowMs * 1000;
const nb = await s3.bulk([
  { body: JSON.stringify({ d: SITE, u: "https://blog.example/", s: "desktop" }), ua: UA, ip: "1", country: "", city: "", ts },
  { body: JSON.stringify({ d: SITE, u: "https://blog.example/", s: "desktop", w: 1 }), ua: UA, ip: "2", country: "", city: "", ts: ts + 1 },
  { body: JSON.stringify({ d: SITE, u: "https://blog.example/", s: "desktop" }), ua: UA, ip: "3", country: "", city: "", ts: ts + 2, sig: '"https://chatgpt.com"' } as any,
]);
await s3.advanceTo(nowMs + 5000);
const ob = await s3.v1(SITE, { kind: "overview", q: { period: "today", filters: [] }, rt: false, have: null, now: null }, "UTC", (nowMs + 5000) * 1000);
ok(nb === 3 && ob.totals.pageviews === 1 && ob.agents.hits === 2 && ob.agents.top.map((r: any) => r.key).sort().join() === "chatgpt,webdriver", "bulk: 1 human, 2 agents", { nb, t: ob.totals, a: ob.agents });

// ---- MCP on top (a backend over this SiteLog)
const backend: AgentBackend = {
  sites: [SITE], tz: TZ, nowUs: () => nowMs * 1000, dashboard: () => "https://blog.example/_a/",
  overview: (_s, q, now) => sl.v1(SITE, { kind: "overview", q, rt: false, have: null, now: null }, TZ, now),
  list: (_s, q, dim, limit, search, channel, now, ext) => sl.v1(SITE, { kind: "list", q, dim, limit, search, channel, now: null, ...(ext?.agent ? { agent: ext.agent } : {}) } as any, TZ, now),
  realtime: async () => ({ visitors: 0, pages: [] }), query: async () => [],
};
const mo: any = await callTool("overview", { period: "7d" }, backend);
ok(mo.ai_agents?.page_views === 8 && mo.ai_agents.top[0].agent === "chatgpt" && mo.ai_agents.top_pages[0].path === "/post" && mo.notes.some((x: string) => /ai_agents/.test(x)), "MCP overview: ai_agents", mo.ai_agents);
ok(mo.totals.pageviews === before.totals.pageviews, "MCP overview: human totals without agents");
const ma: any = await callTool("agents", { period: "7d", agent: "chatgpt" }, backend);
ok(ma.agents.length === 1 && ma.agents[0].page_views === 3 && ma.pages[0].path === "/post" && ma.events[0].event === "Signup", "MCP agents tool: one agent's pages and events", ma);
let err: any = null;
try { await callTool("agents", { period: "7d", agent: "nobody" }, backend); } catch (e) { err = e; }
ok(err?.code === "unknown_agent" && err.valid_values.includes("chatgpt"), "MCP agents tool: unknown agent lists the valid ones", err?.toJSON?.());
const mf: any = await callTool("overview", { period: "7d", filters: { country: "NP" } }, backend);
ok(typeof mf.ai_agents?.unavailable === "string", "MCP overview with a filter agents cannot follow", mf.ai_agents);

console.log(JSON.stringify({ checks: n, fails }));
process.exit(fails ? 1 : 0);
