// v0.5 ingest checks on the DO's logic over node:sqlite: page titles (side table, written only
// on change, in the v1 rows and the etag), bot drop counters (batched rows, 15-minute slots, the overview's
// `dropped` rider, kept across a wake), the core's bot reasons (Bot, NoJs), URL hygiene with an allow-list,
// the outbound/download link lists, and the Cloudflare ASN rule and isolate batch (bots.ts).
//   node scripts/side-test.ts [--wasm core.wasm]     exit 0 = all checks pass
import { readFileSync } from "node:fs";
import { Core, OP, CoreError } from "../src/core/wasm.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog } from "../src/adapters/do/sitelog.ts";
import { localMidnight } from "../src/core/v1.ts";
import { asnBot, asnMode, DropBatch, DROP_FLUSH_N, NEVER_ASNS, CLOUD_ASNS, HOSTING_ASNS } from "../src/adapters/cloudflare/bots.ts";
import { NodeSql } from "./node-sql.ts";

process.removeAllListeners("warning");
const rest = process.argv.slice(2);
const wasm = rest.includes("--wasm") ? rest[rest.indexOf("--wasm") + 1] : new URL("../core/hbcore.wasm", import.meta.url);
const core = await Core.load(new WebAssembly.Module(readFileSync(wasm)));
let fails = 0, n = 0;
const ok = (c: boolean, what: string, got?: unknown) => {
  n++;
  if (!c) {
    fails++;
    console.error("FAIL", what, got === undefined ? "" : JSON.stringify(got));
  }
};

const SITE = "blog.example";
const TZ = "Asia/Kathmandu"; // +05:45: a local midnight inside an hour
let nowMs = Date.UTC(2026, 10, 13, 9, 0);
const sql = new NodeSql();
const sl = new SiteLog(core, sql, SITE, { ...defaultConfig, testMode: true, keepParams: ["page"] },
  { chunk: 1 << 20, walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => sql.transaction(fn) },
  { flushMs: 0, stepGapMs: 1000, virtual: false }, { nowMs: () => nowMs, setAlarm: () => {}, timer: (_ms, fn) => fn() });
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
let ip = 0;
const hit = (u: string, extra: Record<string, unknown> = {}, tsMs = nowMs, drops?: any) =>
  sl.ingest({ body: JSON.stringify({ d: SITE, u, s: "desktop", ...extra }), ua: UA, ip: "10.0.0." + ip++, country: "NP", city: "" }, tsMs * 1000, drops);
const ov = (have: string | null = null) => sl.v1(SITE, { kind: "overview", q: { period: "7d", filters: [] }, rt: true, have, now: null }, TZ, nowMs * 1000);

// ---- titles, URL hygiene
ok((await hit("https://Blog.Example/post/?fbclid=x&page=2#c", { t: "  A post \n" })).ok === true, "pageview accepted");
await hit("https://blog.example/about/", { t: "About" });
await hit("https://blog.example/about", { t: "About" }); // same title: no write
await hit("https://blog.example/plain/"); // no title
let o = await ov();
const pathRow = (k: string) => o.lists.path.rows.find((r: any) => r.key === k);
ok(pathRow("/post?page=2")?.title === "A post", "allow-listed param kept, title cleaned", o.lists.path.rows);
ok(pathRow("/about")?.visitors === 2 && pathRow("/about")?.title === "About", "trailing slash merged, titled", pathRow("/about"));
ok(pathRow("/plain") && !("title" in pathRow("/plain")), "untitled row has no title");
ok(o.lists.entry_page.rows.every((r: any) => r.key !== "/about" || r.title === "About"), "entry rows titled");
ok(o.realtime.pages.some((r: any) => r.title === "About"), "realtime pages titled", o.realtime);
ok(sql.exec("SELECT count(*) AS c FROM titles").toArray()[0].c === 2, "titles written once per change");
ok(o.etag.endsWith(".t2"), "etag carries the titles version", o.etag);
ok((await ov(o.etag)).same === true, "unchanged: same");
// a title change on a day outside the period: the data etag stays, the titles version moves
await hit("https://blog.example/about", { t: "About me" }, nowMs - 40 * 86_400_000);
const o2 = await ov(o.etag);
ok(!o2.same && o2.etag.endsWith(".t3") && o2.etag.slice(0, -3) === o.etag.slice(0, -3), "title change alone: not same", o2.etag);
ok(o2.lists.path.rows.find((r: any) => r.key === "/about")?.title === "About me", "new title served");
ok((await ov(o.etag.slice(0, -3))).same !== true, "an etag without the titles suffix is not same");
sl.wake();
ok((await ov(o2.etag)).same === true, "titles reloaded after a wake: same etag");
const lst = await sl.v1(SITE, { kind: "list", q: { period: "7d", filters: [] }, dim: "path", limit: 10, search: "abo", now: null }, TZ, nowMs * 1000);
ok(lst.rows[0]?.title === "About me", "list rows titled", lst);
// custom events do not set titles
await hit("https://blog.example/plain", { n: "signup", t: "Not a title" });
ok(!sql.exec("SELECT 1 FROM titles WHERE path = '/plain'").toArray().length, "custom events do not set titles");

// ---- the core's bot reasons
const reason = (body: object, ua = UA) => {
  try {
    core.call(OP.ingest, { body: JSON.stringify(body), ua, ip: "1.1.1.1", country: "", city: "", ts: nowMs * 1000, salt: "00".repeat(16), sites: null });
    return "ok";
  } catch (e) {
    return e instanceof CoreError ? e.message : "throw";
  }
};
ok(reason({ d: SITE, u: "https://blog.example/" }) === "NoJs", "no screen class: NoJs");
ok(reason({ d: SITE, u: "https://blog.example/", s: "desktop" }, "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)") === "Bot", "bot UA: Bot");
ok(reason({ d: SITE, u: "https://blog.example/", s: "desktop" }, "Dalvik/2.1.0 (Linux; U; Android 13)") === "Bot", "no Mozilla/ prefix: Bot");
ok(reason({ d: SITE, u: "https://blog.example/", s: "desktop" }) === "ok", "browser: ok");

// ---- drop counters: 15-minute slots, batched rows, the overview rider
const today0 = localMidnight("2026-11-13", TZ) / 1000; // 2026-11-12 18:15 UTC
const slot = (ms: number) => Math.floor((ms * 1000) / 900_000_000);
await hit("https://blog.example/", {}, nowMs, [[slot(today0 - 10 * 60_000), "ua", 5], [slot(today0 + 5 * 60_000), "ua", 3], [slot(today0 + 60_000), "asn", 2]]);
sl.dropsNow([[slot(nowMs - 60_000), "nojs", 4], [slot(nowMs), "bogus-reason-too-long", 1], [1.5, "ua", 1], [slot(nowMs), "zero", 0]]);
o = await ov();
ok(o.dropped?.today?.total === 9 && o.dropped.today.ua === 3 && o.dropped.today.asn === 2 && o.dropped.today.nojs === 4, "today's drops by reason (a :45 zone)", o.dropped);
ok(o.dropped?.period?.total === 14 && o.dropped.period.ua === 8, "period drops", o.dropped);
ok((await ov(o.etag)).dropped.today.total === 9, "the rider rides a `same` answer too");
sl.wake();
ok((await ov()).dropped.today.total === 9, "drops kept across a wake (written)");
ok(sql.exec("SELECT count(*) AS c FROM drops").toArray()[0].c === 4, "one row per (slot, reason)");
// a replayed clock 100 days back (test mode, worker-diff): slots older than the in-memory window come from SQLite
const back = nowMs - 100 * 86_400_000;
sl.dropsNow([[slot(back), "ua", 6]]);
const ovAt = (ms: number) => sl.v1(SITE, { kind: "overview", q: { period: "today", filters: [] }, rt: false, have: null, now: null }, TZ, ms * 1000);
ok((await ovAt(back)).dropped?.today?.ua === 6, "old slot counted once before a wake", (await ovAt(back)).dropped);
sl.wake();
ok((await ovAt(back)).dropped?.today?.total === 6 && (await ovAt(nowMs)).dropped?.today?.total === 9, "old slot from SQLite after a wake", (await ovAt(back)).dropped);

// ---- outbound and download URLs
for (const [name, url] of [["Outbound Link: Click", "https://github.com/x"], ["Outbound Link: Click", "https://github.com/x"], ["Outbound Link: Click", "https://news.ycombinator.com/"], ["File Download", "https://blog.example/a.pdf"], ["signup", "https://github.com/x"]] as const)
  await hit("https://blog.example/post", { n: name, p: { url } });
const lk = (dim: "outbound" | "download", search = "") => sl.v1(SITE, { kind: "list", q: { period: "7d", filters: [] }, dim, limit: 10, search, now: null }, TZ, nowMs * 1000);
const ob = await lk("outbound");
ok(ob.total === 2 && ob.rows[0].key === "https://github.com/x" && ob.rows[0].events === 2 && ob.rows[1].key === "https://news.ycombinator.com/", "outbound list", ob);
const dl = await lk("download");
ok(dl.total === 1 && dl.rows[0].key === "https://blog.example/a.pdf", "download list", dl);
ok((await lk("outbound", "NEWS")).total === 1, "link search");

// ---- Cloudflare: the ASN rule and the isolate's batch
ok(asnMode(undefined) === "cloud" && asnMode("strict") === "strict" && asnMode("bogus") === "cloud", "BOT_ASN default cloud");
ok(asnBot("cloud", 16509) && asnBot("cloud", 396982) && !asnBot("cloud", 24940) && !asnBot("cloud", 0), "cloud: hyperscalers only");
ok([...NEVER_ASNS].every((a) => !CLOUD_ASNS.has(a) && !HOSTING_ASNS.has(a)), "never-drop relays are in no drop list");
ok(asnBot("strict", 24940) && asnBot("strict", 9009) && !asnBot("strict", 13335) && !asnBot("strict", 36183) && !asnBot("off", 16509), "strict: + hosting, never relays");
const b = new DropBatch();
b.add("a", 900_000_000 * 10 + 5, "ua", 0);
b.add("a", 900_000_000 * 10 + 9, "ua", 0);
b.add("a", 900_000_000 * 11, "asn", 0);
ok(b.due(1000).length === 0 && b.due(600_000)[0] === "a", "batch due after 10 minutes");
ok(JSON.stringify(b.take("a")) === JSON.stringify([[10, "ua", 2], [11, "asn", 1]]) && b.take("a") === undefined, "batch take");
for (let i = 0; i < DROP_FLUSH_N; i++) b.add("c", 0, "ua", 0);
ok(b.due(0)[0] === "c", "batch due when big");

console.log(JSON.stringify({ checks: n, fails }));
process.exit(fails ? 1 : 0);
