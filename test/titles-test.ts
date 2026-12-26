// Page titles in the object (src/adapters/do/sitelog.ts) over node:sqlite: a title changed twice in one batch, a failed
// write and the visit that repairs it, the etag, lists and agent lists, two sites, more titles than memory keeps,
// and an install made before the index on `titles`, including a first wake that fails half-way.
// How many rows a wake reads is measured in workerd: test/wake-test.mjs.
//   node --experimental-transform-types test/titles-test.ts     exit 0 = all checks pass
import { readFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog } from "../src/adapters/do/sitelog.ts";
import { SCHEMA } from "../src/adapters/do/storage.ts";
import { agentIn } from "./agent-in.ts";
import { NodeSql } from "./node-sql.ts";

process.removeAllListeners("warning");
const core = await Core.load(new WebAssembly.Module(readFileSync(new URL("../core/hbcore.wasm", import.meta.url))));
let fails = 0, n = 0;
const ok = (c: boolean, what: string, got?: unknown) => {
  n++;
  if (!c) { fails++; console.error("FAIL", what, got === undefined ? "" : JSON.stringify(got).slice(0, 600)); }
};
const SITE = "blog.example", UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
let nowMs = Date.UTC(2026, 10, 13, 9, 0), ip = 0;

/** SQLite that throws at the k-th statement matching a pattern */
class Sql extends NodeSql {
  fail: { re: RegExp; k: number } | null = null;
  seen: string[] = [];
  exec(q: string, ...b: unknown[]) {
    this.seen.push(q);
    if (this.fail?.re.test(q) && --this.fail.k === 0) { this.fail = null; throw new Error("disk"); }
    return super.exec(q, ...b);
  }
}
/** an object over `sql`: a new one over the same database is what a wake is */
function open(sql: Sql, site = SITE, flushMs = 0) {
  const timers: (() => void)[] = [];
  const sl = new SiteLog(core, sql, site, { ...defaultConfig, testMode: true }, { chunk: 1 << 20, walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => sql.transaction(fn) },
    { flushMs, stepGapMs: 1000, virtual: false }, { nowMs: () => nowMs, setAlarm: () => {}, timer: (_ms, fn) => void (flushMs ? timers.push(fn) : fn()) });
  const facts = (p: string, t?: string, x: object = {}) => ({ body: JSON.stringify({ d: site, u: `https://${site}${p}`, s: "desktop", ...(t === undefined ? {} : { t }), ...x }), ua: UA, ip: "10.0.0." + (ip++ % 250), country: "NP", city: "" });
  return {
    sl,
    hit: (p: string, t?: string) => sl.ingest(facts(p, t), nowMs * 1000),
    agent: (p: string, t?: string) => { const f = facts(p, t); return sl.agentIngest(f, agentIn(core, f, "claude"), nowMs * 1000); },
    flush: () => { nowMs += flushMs; for (const f of timers.splice(0)) f(); },
    ov: (have: string | null = null) => sl.v1(site, { kind: "overview", q: { period: "7d", filters: [] }, rt: true, have, now: null }, "UTC", nowMs * 1000),
    list: (dim: string, search = "", limit = 100) => sl.v1(site, { kind: "list", q: { period: "7d", filters: [] }, dim, limit, search, now: null } as any, "UTC", nowMs * 1000),
  };
}
const rows = (sql: Sql) => Object.fromEntries(sql.db.prepare("SELECT path, title, v FROM titles ORDER BY path").all().map((r: any) => [r.path, [r.title, r.v]]));
const title = (o: any, key: string, dim = "path") => (o.lists ? o.lists[dim].rows : o.rows).find((r: any) => r.key === key)?.title;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---- one batch: a title changed and changed back, a second page, the same title again
{
  const sql = new Sql(), a = open(sql, SITE, 1000);
  await a.hit("/first", "First"); // the leading edge: written at once
  const ps = [a.hit("/a", "One"), a.hit("/a", "Two"), a.hit("/b", "B"), a.hit("/a", "One"), a.hit("/a", "One"), a.hit("/first", "First")];
  await new Promise((r) => setTimeout(r, 20));
  ok(!("/a" in rows(sql)), "a batch in memory is not written yet");
  a.flush(); await Promise.all(ps);
  ok(eq(rows(sql), { "/a": ["One", 5], "/b": ["B", 4], "/first": ["First", 1] }), "the last title of the batch wins, one version per change", rows(sql));
  const o = await a.ov(), w = await open(sql).ov();
  ok(o.etag === w.etag && o.etag.endsWith(".t5") && title(w, "/a") === "One", "a wake sees the same titles and etag", [o.etag, w.etag]);
}

// ---- a write that fails half-way through the titles; the next visit repairs it
{
  const sql = new Sql(), a = open(sql, SITE, 1000);
  await a.hit("/a", "Old");
  const ps = [a.hit("/a", "New"), a.hit("/b", "B"), a.hit("/c", "C")].map((p) => p.then(() => "ok", () => "failed"));
  await new Promise((r) => setTimeout(r, 20));
  sql.fail = { re: /^INSERT INTO titles/, k: 2 };
  a.flush();
  ok(eq(await Promise.all(ps), ["failed", "failed", "failed"]), "the failed commit is reported");
  ok(eq(rows(sql), { "/a": ["New", 2] }), "one title was written, two were not", rows(sql));
  let o = await a.ov();
  ok(title(o, "/a") === "New" && title(o, "/b") === undefined && o.etag.endsWith(".t2"), "memory forgets the titles that were not written", [o.etag, o.lists.path.rows]);
  nowMs += 5000; await a.hit("/b", "B"); await new Promise((r) => setTimeout(r, 5)); nowMs += 5000; await a.hit("/c", "C");
  ok(eq(rows(sql), { "/a": ["New", 2], "/b": ["B", 3], "/c": ["C", 4] }), "the next visits write them", rows(sql));
  ok((await a.ov(o.etag)).same !== true, "and the etag moves");
  // the event's own commit fails before the titles: they stay in memory and go with the next one
  nowMs += 5000; sql.fail = { re: /^(UPDATE|INSERT INTO) wal/, k: 1 };
  ok(await a.hit("/a", "Newer").then(() => false, () => true) && rows(sql)["/a"][0] === "New", "a failed event commit");
  nowMs += 5000; await a.hit("/c", "C");
  ok(eq(rows(sql)["/a"], ["Newer", 5]) && title(await a.ov(), "/a") === "Newer", "its title goes with the next commit", rows(sql));
}

// ---- lists, agent lists, realtime; two sites with the same path; the etag across wakes
{
  const sql = new Sql(), sql2 = new Sql(), a = open(sql), b = open(sql2, "two.example");
  await a.hit("/p", "Mine"); await b.hit("/p", "Theirs"); await a.hit("/plain");
  for (let i = 0; i < 8; i++) for (let k = 0; k <= i; k++) await a.agent("/x" + i, "Page " + i);
  const o = await a.ov();
  ok(title(o, "/p") === "Mine" && title(await b.ov(), "/p") === "Theirs", "each site has its own titles");
  ok(title(o, "/p", "entry_page") === "Mine" && o.realtime.pages.some((r: any) => r.title === "Mine") && !("title" in o.lists.path.rows.find((r: any) => r.key === "/plain")), "entry pages and realtime have titles, an untitled page none");
  ok(eq(o.agents.pages.map((r: any) => r.title), [7, 6, 5, 4, 3].map((i) => "Page " + i)) && o.agents.pages_total === 8, "the agents block has titles", o.agents);
  const w = open(sql);
  ok((await w.ov(o.etag)).same === true, "a wake keeps the etag");
  ok(title(await w.list("path", "/p"), "/p") === "Mine", "a list after a wake has titles");
  ok((await w.list("agent_page")).rows.every((r: any) => r.title === "Page " + r.key.slice(2)), "the agents' pages have titles");
  const s = await w.list("agent_page", "page 0", 1);
  ok(s.total === 1 && s.rows[0].key === "/x0", "a search finds an agent's page by its title, however low it ranks", s);
  await w.agent("/p", "Renamed by an agent's visit");
  const o2 = await w.ov(o.etag);
  ok(!o2.same && title(o2, "/p") === "Renamed by an agent's visit", "a title changed by an agent's visit moves the etag", o2.etag);
}

// ---- more titles than memory keeps
{
  const sql = new Sql(), a = open(sql);
  await a.hit("/p0", "T0");
  const ins = sql.db.prepare("INSERT INTO titles (path, title, v) VALUES (?, ?, ?)");
  sql.db.exec("BEGIN"); for (let i = 1; i <= 12_000; i++) ins.run("/p" + i, "T" + i, i + 1); sql.db.exec("COMMIT");
  const w = open(sql);
  for (let i = 0; i <= 12_000; i += 2) await w.hit("/p" + i, "T" + i);
  const before = (sql.db.prepare("SELECT count(*) c, max(v) v FROM titles").get() as any);
  ok(before.c === 12_001 && before.v === 12_001, "known titles are not written again", before);
  await w.hit("/p0", "New"); await w.hit("/p1", "New too");
  ok(eq([rows(sql)["/p0"], rows(sql)["/p1"]], [["New", 12_002], ["New too", 12_003]]), "versions go on from the stored maximum");
}

// ---- an install from before the index
const indexes = (sql: Sql) => sql.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'titles_v'").all().length;
{
  const sql = new Sql(), a = open(sql);
  await a.hit("/a", "A"); await a.hit("/b", "B");
  const o = await a.ov();
  sql.db.exec("DROP INDEX titles_v");
  // the first wake fails before, at and after the index
  for (const at of [1, SCHEMA.findIndex((x) => x.includes("titles_v")) + 1, SCHEMA.length]) {
    sql.fail = { re: /^CREATE/, k: at };
    let threw = false;
    try { open(sql); } catch { threw = true; }
    ok(threw && Object.keys(rows(sql)).length === 2, `a first wake that fails at statement ${at} loses nothing`);
  }
  sql.db.exec("DROP INDEX IF EXISTS titles_v");
  for (const wake of ["first", "second"]) {
    const w = open(sql);
    ok(indexes(sql) === 1 && (await w.ov(o.etag)).same === true, `the ${wake} wake: the index is there and nothing changed`);
  }
  const plan = sql.db.prepare("EXPLAIN QUERY PLAN SELECT max(v) AS v FROM titles").all().map((r: any) => r.detail).join();
  ok(/SEARCH titles USING .*titles_v/.test(plan), "the version comes from the index", plan);
}

console.log(JSON.stringify({ checks: n, fails }));
process.exit(fails ? 1 : 0);
