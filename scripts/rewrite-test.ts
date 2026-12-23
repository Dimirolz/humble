// The one-off v0.5 rewrite (POST /api/admin/rewrite) on the DO's logic over node:sqlite: events
// stored by the v0.4.1 core (pre-hygiene paths: trailing slashes, decoded once) are rewritten through the core's
// tidy_path; visitor ids, timestamps and every other field stay; totals per day stay; only path keys merge; titles
// stay; the derived blocks (sealed shards, day rollups) are rebuilt; a dry run writes nothing; a second run is a no-op;
// the optional drop removes only the matching events on the given days.
//   node scripts/rewrite-test.ts --old OLD.wasm [--wasm NEW.wasm]     exit 0 = all checks pass
//   (OLD.wasm: git show 04fa88d:spikes/cf-serverless/core/hbcore.wasm)
import { readFileSync } from "node:fs";
import { Core, OP } from "../src/core/wasm.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog } from "../src/adapters/do/sitelog.ts";
import { exportEvents, type RawEvent } from "../src/core/export.ts";
import { NodeSql } from "./node-sql.ts";

process.removeAllListeners("warning");
const rest = process.argv.slice(2);
const arg = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
const load = async (p: string | URL) => Core.load(new WebAssembly.Module(readFileSync(p)));
const core = await load(arg("--wasm") ?? new URL("../core/hbcore.wasm", import.meta.url));
const old = await load(arg("--old") ?? "/tmp/runs/rw/hbcore-v041.wasm");
let fails = 0, n = 0;
const ok = (c: boolean, what: string, got?: unknown) => {
  n++;
  if (!c) {
    fails++;
    console.error("FAIL", what, got === undefined ? "" : JSON.stringify(got).slice(0, 600));
  }
};

const SITE = "blog.example";
const DAY_US = 86_400_000_000;
const D0 = Math.floor(Date.UTC(2026, 10, 20) / 86_400_000); // first old day
let nowMs = Date.UTC(2026, 10, 30, 9, 0);
const TODAY = Math.floor(nowMs / 86_400_000);
const sql = new NodeSql();
const sl = new SiteLog(core, sql, SITE, { ...defaultConfig, testMode: true, keepParams: ["page"] },
  { chunk: 1 << 20, walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => sql.transaction(fn) },
  { flushMs: 0, stepGapMs: 1000, virtual: false }, { nowMs: () => nowMs, setAlarm: () => {}, timer: (_ms, fn) => fn() });
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const SALT = "ab".repeat(16);

// pre-v0.5 URLs and the path the v0.4.1 core stored -> the path after the rewrite
const OLD_URLS: [string, string][] = [
  ["https://Blog.Example/", "/"],
  ["https://blog.example/orbterm/", "/orbterm"],
  ["https://blog.example/orbterm", "/orbterm"],
  ["https://blog.example/Post/", "/Post"],
  ["https://blog.example/a%20b/", "/a b"],
  ["https://blog.example/100%25/", "/100%"],
  ["https://blog.example/s/?page=2&fbclid=x#c", "/s"],
  ["https://blog.example//", "/"],
  ["https://blog.example/x%2541/", "/x%41"], // decoded once at ingest; a second decode would make it /xA
];
let ipn = 0;
const oldHit = (u: string, tsUs: number, extra: Record<string, unknown> = {}) => {
  const ip = `10.${(ipn >> 16) & 255}.${(ipn >> 8) & 255}.${ipn++ & 255}`;
  const r = old.call(OP.ingest, { body: JSON.stringify({ d: SITE, u, s: "desktop", r: "https://news.example/x", ...extra }), ua: UA, ip, country: "DE", city: "Berlin", ts: tsUs, salt: SALT, sites: null });
  return { site: r.json.site, day: r.json.day, data: r.bufs[0] };
};
// old days: D0..D0+4; D0+2 is big (several shards + a day rollup); a few visitors return within a day (sessions)
for (let d = 0; d < 5; d++) {
  const recs = [];
  const count = d === 2 ? 20_000 : 300;
  for (let i = 0; i < count; i++) {
    const [u] = OLD_URLS[i % OLD_URLS.length];
    const ts = (D0 + d) * DAY_US + Math.floor((i / count) * 86_000) * 1_000_000 + (i % 1000);
    if (i % 50 === 7) { ipn--; } // the same ip again: same visitor
    recs.push(oldHit(u, ts, i % 97 === 0 ? { n: "signup", p: { plan: "pro" } } : {}));
    if (recs.length >= 2000) sl.st.flushBatch(recs.splice(0));
  }
  if (recs.length) sl.st.flushBatch(recs);
}
nowMs = Date.UTC(2026, 10, 30, 6, 0);
await sl.compact(nowMs * 1000, 10_000, true, false);
// v0.5 data today: the titled page and two check hits
let ip5 = 0;
const hit = (u: string, extra: Record<string, unknown> = {}) =>
  sl.ingest({ body: JSON.stringify({ d: SITE, u, s: "desktop", ...extra }), ua: UA, ip: "172.16.0." + ip5++, country: "NP", city: "" }, nowMs * 1000);
ok((await hit("https://blog.example/orbterm/", { t: "Orbterm" })).ok === true, "v0.5 hit");
ok((await hit("https://blog.example/?utm_source=humble-check-v05")).ok === true, "check hit 1");
ok((await hit("https://blog.example/about?utm_source=humble-check-v05")).ok === true, "check hit 2");
for (let i = 0; i < 10; i++) await hit("https://blog.example/post/" + (i % 3) + "/");
ok((await hit("https://blog.example/post/?utm_source=newsletter")).ok === true, "another utm_source: kept by the drop");
ok((await hit("https://blog.example/s/?page=2&fbclid=y")).ok === true, "v0.5 hit with an allow-listed param");

// ---- snapshot helpers
const days = () => sl.st.getDays(SITE, -1e9, 1e9);
const dump = async () => {
  const out = new Map<number, RawEvent[]>();
  for (let d = D0; d <= TODAY; d++) out.set(d, await exportEvents(core, sl.st, SITE, d * DAY_US, (d + 1) * DAY_US));
  return out;
};
const dayIso = (d: number) => new Date(d * 86_400_000).toISOString().slice(0, 10);
const totals = async (d: number) => {
  const o = await sl.v1(SITE, { kind: "overview", q: { period: "custom", from: dayIso(d), to: dayIso(d), filters: [] }, rt: false, have: null, now: null }, "UTC", nowMs * 1000);
  return o.totals ?? o.summary ?? o;
};
const list = async (dim: string) =>
  (await sl.v1(SITE, { kind: "list", q: { period: "custom", from: dayIso(D0), to: dayIso(TODAY), filters: [] }, dim, limit: 1000, search: "", channel: null, now: null } as any, "UTC", nowMs * 1000)).rows;
const sealedOld = async () => (await days()).filter((r) => r.day < TODAY).every((r) => r.segs.every((g) => g.sealed));

await sl.compact(nowMs * 1000, 10_000, true, false);
const pre = await dump();
const preT = new Map<number, unknown>();
for (let d = D0; d <= TODAY; d++) preT.set(d, await totals(d));
const preList = await list("path");
const preRows = await days();
const big = preRows.find((r) => r.day === D0 + 2)!;
ok(big.segs.length > 2 && big.segs.some((g) => g.rollupOnly), "the big day has shards and a day rollup", big.segs.map((g) => [g.n, g.rollupOnly]));
ok(preList.some((r: any) => r.key === "/orbterm/") && preList.some((r: any) => r.key === "/orbterm"), "before: two orbterm rows");
ok((await sealedOld()), "before: old days sealed");

// ---- dry run: no writes
const v0 = (await sl.eng.state()).version;
const objs0 = sql.exec("SELECT count(*) AS c FROM obj").toArray()[0].c;
const dry = await sl.rewrite({ dry: true });
ok(dry.dry === true && dry.changed > 0 && dry.daysWritten === 0, "dry: counts, writes nothing", { ...dry, days: undefined });
ok((await sl.eng.state()).version === v0 && sql.exec("SELECT count(*) AS c FROM obj").toArray()[0].c === objs0, "dry: state and objects unchanged");
ok(JSON.stringify(await days()) === JSON.stringify(preRows), "dry: manifest unchanged");

// ---- the real run, with the drop of the check hits today
const r1 = await sl.rewrite({ drop: { dim: "utm_source", value: "humble-check-v05" }, dropDays: [TODAY] });
ok(r1.dropped === 2 && r1.daysWritten >= 5, "real run: 2 dropped, old days written", { ...r1, days: undefined });
ok(r1.events === dry.events, "real run sees the same events as the dry run", [r1.events, dry.events]);
const post = await dump();
let mism = 0, checked = 0;
for (let d = D0; d <= TODAY; d++) {
  const a = pre.get(d)!.filter((e) => !(d === TODAY && e.strs[12] === "humble-check-v05"));
  const b = post.get(d)!;
  if (a.length !== b.length) { ok(false, `day ${dayIso(d)}: event count`, [a.length, b.length]); continue; }
  const key = (e: RawEvent) => `${e.ts}|${e.visitor}|${e.type}`;
  const sa = [...a].sort((x, y) => key(x) < key(y) ? -1 : 1), sb = [...b].sort((x, y) => key(x) < key(y) ? -1 : 1);
  for (let i = 0; i < sa.length; i++) {
    const x = sa[i], y = sb[i];
    checked++;
    const want = d < TODAY ? (x.strs[0] === "" ? "/" : x.strs[0].replace(/\/+$/, "") || "/") : x.strs[0];
    if (key(x) !== key(y) || y.strs[0] !== want || JSON.stringify(x.strs.slice(1)) !== JSON.stringify(y.strs.slice(1))) {
      if (mism++ < 3) console.error("diff", dayIso(d), x, y);
    }
  }
}
ok(mism === 0 && checked > 20_000, "events identical except the path (and the dropped check hits)", { mism, checked });
const pathsAfter = new Set([...post.values()].flat().filter((e) => e.ts < TODAY * DAY_US).map((e) => e.strs[0]));
ok(JSON.stringify([...pathsAfter].sort()) === JSON.stringify([...new Set(OLD_URLS.map(([, p]) => p))].sort()), "old paths = the expected v0.5 keys", [...pathsAfter]);
for (let d = D0; d <= TODAY; d++) {
  const t = await totals(d);
  if (d < TODAY) ok(JSON.stringify(t) === JSON.stringify(preT.get(d)), `totals equal on ${dayIso(d)}`, [preT.get(d), t]);
  else {
    const a: any = preT.get(d), b: any = t;
    ok(b.pageviews === a.pageviews - 2 && b.visitors === a.visitors - 2, "today: minus the 2 check hits (2 visitors)", [a, b]);
  }
}
const postList = await list("path");
const orb = postList.filter((r: any) => r.key.startsWith("/orbterm"));
const preOrb = preList.filter((r: any) => r.key.startsWith("/orbterm")).reduce((s: number, r: any) => s + r.pageviews, 0);
ok(orb.length === 1 && orb[0].key === "/orbterm" && orb[0].title === "Orbterm" && orb[0].pageviews === preOrb, "one /orbterm row, titled, pageviews summed", orb);
ok(!postList.some((r: any) => r.key.length > 1 && r.key.endsWith("/")), "no trailing-slash keys left", postList.map((r: any) => r.key));
ok(postList.some((r: any) => r.key === "/s?page=2"), "allow-listed params of v0.5 data kept", postList.map((r: any) => r.key));
const postRows = await days();
const big2 = postRows.find((r) => r.day === D0 + 2)!;
ok(big2.segs.length > 2 && big2.segs.some((g) => g.rollupOnly) && (await sealedOld()), "after: shards sealed and the day rollup rebuilt", big2.segs.map((g) => [g.n, g.sealed, g.rollupOnly]));
ok(big2.segs.filter((g) => !g.rollupOnly).reduce((s, g) => s + g.n, 0) === 20_000, "the big day keeps its 20000 events");
let st = (await sl.eng.state()).body;
ok(st.work.every((w) => w.endsWith("\u0000" + TODAY)), "work left only for the open day", st.work);
ok((st.trash ?? []).length > 0, "old objects trashed (deleted after the grace)");
nowMs += 2 * 3_600_000;
await sl.compact(nowMs * 1000, 10_000, false, false);
st = (await sl.eng.state()).body;
ok(!(st.trash ?? []).length, "trash emptied after the grace", st.trash?.length);
const live = new Set(postRows.flatMap((r) => r.segs.map((g) => g.k)));
const stored = new Set(sql.exec("SELECT DISTINCT key AS k FROM obj").toArray().map((x: any) => x.k));
ok([...stored].every((k) => live.has(k as string)), "old objects deleted", [...stored].filter((k) => !live.has(k as string)).length);

// ---- idempotent: a second run changes nothing
const v1 = (await sl.eng.state()).version;
const r2 = await sl.rewrite({ drop: { dim: "utm_source", value: "humble-check-v05" }, dropDays: [TODAY] });
ok(r2.changed === 0 && r2.dropped === 0 && r2.daysWritten === 0, "second run: no-op", { ...r2, days: undefined });
ok(JSON.stringify(await days()) === JSON.stringify(postRows), "second run: manifest unchanged", [v1, (await sl.eng.state()).version]);

// ---- a drop on another day only: today's events stay
const r3 = await sl.rewrite({ drop: { dim: "path", value: "/post/1" }, dropDays: [D0] });
ok(r3.dropped === 0 && r3.daysWritten === 0, "drop limited to its days", { ...r3, days: undefined });

console.log(JSON.stringify({ checks: n, fails, events: r1.events, changed: r1.changed, dropped: r1.dropped, daysWritten: r1.daysWritten }));
process.exit(fails ? 1 : 0);
