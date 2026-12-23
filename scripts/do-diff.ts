// Node differential and crash fuzz for the DO log mode: one SiteLog (the Durable Object's logic) per
// site over node:sqlite, events replayed on their own clock through the group commit (virtual time:
// batch flushes, alarms with one compaction step each, hibernation after 10 s idle), then the query
// file answered from each site's DO storage. Usage:
//   node scripts/do-diff.ts EVENTS.jsonl QUERIES.json OUT.json [--no-rollups] [--tail N] [--part 300]
//        [--age-min 15] [--merge 2000] [--fanout 4] [--flush-ms 1000] [--variant A|B] [--seed S]
//        [--crash P] [--restart-idle P] [--restart P] [--flush-crash P] [--tail-steps K] [--race P] [--chunk BYTES] [--no-liveness]
// Faults: --crash throws at the compaction crash points (object put, before/after the manifest commit,
// in the DO commit) with probability P (the alarm fails and is retried); --restart-idle replaces the
// object by a fresh instance over the same SQLite when nothing is pending (hibernation/eviction/deploy);
// both are lossless, so the differential must stay at 0. --restart (also with a batch pending) and
// --flush-crash (the WAL write fails) lose the pending requests: then only the counting invariant is
// checked, i.e. events counted = events acknowledged (none lost after an ack, none counted twice).
import { parseOverview, parseList, parseExport, localDate, V1Error } from "../src/core/v1.ts";
import { channelsCheck } from "./channels-check.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { runQueries, storageSource, currentDayRollup } from "../src/core/engine.ts";
import { serveFx } from "../src/core/fx.ts";
import type { Storage } from "../src/core/interfaces.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog } from "../src/adapters/do/sitelog.ts";
import { NodeSql, MemR2 } from "./node-sql.ts";

process.removeAllListeners("warning");
const [evf, qf, outf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: number) => (rest.includes(k) ? +rest[rest.indexOf(k) + 1] : d);
const sarg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const useRollups = !rest.includes("--no-rollups");
// filter-set blocks: "wire" = as the browser gets them (serveFx in the object: segment keys + log position,
// resolved against the object's own manifest and WAL), "local" = computed by the reader, "off";
// "do" = the queries answered by the object itself (SiteLog.query: blocks first, block cache in SQLite),
// each query twice (the second from the cache, and with its etag: must come back "same"); --mid P runs
// random queries during the replay with probability P per batch, so cached blocks of days that late
// events re-seal must be evicted or never hit; --no-prefer: rollups before blocks; --no-fxc: no SQLite cache
const fxMode = sarg("--fx", "wire");
const tailN = arg("--tail", 0);
const variant = sarg("--variant", "B");
const flushMs = arg("--flush-ms", 1000);
const wasm = rest.includes("--wasm") ? rest[rest.indexOf("--wasm") + 1] : new URL("../core/hbcore.wasm", import.meta.url);
const core = await Core.load(new WebAssembly.Module(readFileSync(wasm)));
const cfg = {
  ...defaultConfig, testMode: true,
  partEvents: arg("--part", 300), partAgeUs: arg("--age-min", 15) * 60_000_000, mergeEvents: arg("--merge", 2000), mergeFanout: arg("--fanout", 4), codec: arg("--codec", 1),
};
const P = { race: arg("--race", 0), crash: arg("--crash", 0), restartIdle: arg("--restart-idle", 0), restart: arg("--restart", 0), flushCrash: arg("--flush-crash", 0) };
let rnd = arg("--seed", 1) >>> 0 || 1;
const rand = () => ((rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0) / 2 ** 32);
class Crash extends Error {}
const crashes: Record<string, number> = {};
const maybe = (p: number, pt: string) => {
  if (p > 0 && rand() < p) {
    crashes[pt] = (crashes[pt] ?? 0) + 1;
    throw new Crash(pt);
  }
};
const r2 = new MemR2();
const sqls = new Map<string, NodeSql>();
const logs = new Map<string, SiteLog>();
let faults = true;
let tailPhase = false;
function make(site: string): SiteLog {
  let sql = sqls.get(site);
  if (!sql) sqls.set(site, (sql = new NodeSql()));
  const s = sql;
  const sl = new SiteLog(core, s, site, cfg, { r2: variant === "A" ? (r2 as any) : undefined, chunk: arg("--chunk", 1 << 20), walRowEvents: 2000, walRowBytes: 1 << 20, transaction: (fn) => s.transaction(fn) },
    { flushMs, stepGapMs: 1000, virtual: true }, { nowMs: () => 0, setAlarm: () => {}, timer: () => {} });
  sl.tolerate = (e) => e instanceof Crash;
  sl.paused = tailPhase;
  sl.prefer = prefer;
  sl.st.fxcOn = fxcOn;
  sl.st.fxcPerDay = arg("--fxc-per-day", 1e9);
  sl.yieldEvents = arg("--yield-events", 400_000);
  sl.st.fxcMaxBytes = arg("--fxc-max-bytes", 200 << 20);
  sl.eng.hook = (pt) => faults && maybe(P.crash, pt);
  sl.st.hook = (pt) => faults && pt.startsWith("commit") && maybe(P.crash, "do-" + pt);
  sl.hook = (pt) => faults && pt === "flush" && maybe(P.flushCrash, "flush");
  return sl;
}
const get = (site: string) => {
  let sl = logs.get(site);
  if (!sl) logs.set(site, (sl = make(site)));
  return sl;
};
const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const siteOf = (it: any) => {
  try {
    return String(JSON.parse(it.body).d ?? "");
  } catch {
    return "";
  }
};
const t0 = performance.now();
let lostByRestart = 0, restarts = 0, submitted = 0, flushErrors = 0;
async function feed(items: any[]) {
  const by = new Map<string, any[]>();
  for (const it of items) {
    const s = siteOf(it);
    (by.get(s) ?? by.set(s, []).get(s)!).push(it);
  }
  for (const [site, its] of by) {
    const sl = get(site);
    // one request at a time so an injected flush failure fails only its own requests
    for (const it of its) {
      try {
        submitted += await sl.bulk([it]);
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
        flushErrors++;
        sl.acct.lost++;
      }
    }
  }
}
function restartMaybe() {
  for (const [site, sl] of logs) {
    const idle = sl.stats().pending === 0;
    if ((P.restartIdle > 0 && idle && rand() < P.restartIdle) || (P.restart > 0 && rand() < P.restart)) {
      lostByRestart += sl.kill();
      const nsl = make(site);
      nsl.adopt(sl);
      logs.set(site, nsl);
      restarts++;
    }
  }
}
const midP = arg("--mid", 0);
let midQs: any[] = [];
let midRuns = 0;
// etags seen during the replay: a final result with the same etag must have the same rows
const midSeen = new Map<string, { etag: string; rows: string }>();
const prefer = !rest.includes("--no-prefer");
const fxcOn = !rest.includes("--no-fxc");
async function midQueries() {
  if (fxMode !== "do" || !midP || rand() >= midP) return;
  if (!midQs.length) midQs = JSON.parse(readFileSync(qf, "utf8"));
  for (let j = 0; j < 6; j++) {
    const q = midQs[Math.floor(rand() * midQs.length)];
    if (!logs.has(q.site)) continue;
    await get(q.site).query(q.site, [q], { useRollups }).then((r) => { midSeen.set(q.id, { etag: r.results[0].etag, rows: JSON.stringify(r.results[0].rows) }); if (process.env.DBG) console.error("mid", q.id, r.stats?.fxDays, get(q.site).st.meter.fxc_puts); }).catch((e) => { if (process.env.DBG) console.error("miderr", String(e?.message).slice(0, 100)); if (!/core|query|filter|group|bad|unknown/i.test(String(e?.message))) throw e; });
    midRuns++;
  }
}
const cut = lines.length - tailN;
// --late N (do mode): N random events of the main part are held back, every query runs once (caching
// blocks of sealed days), then the held-back events arrive late: their days re-open and re-seal, so the
// cached blocks of those days must be evicted (and never hit)
const lateN = arg("--late", 0);
const late = new Set<number>();
while (late.size < Math.min(lateN, cut)) late.add(Math.floor(rand() * cut));
let evictedBeforeLate = 0;
const raceQ = arg("--race-query", 0);
let raceRuns = 0, raceStale = 0, raceDiffs = 0;
for (let i = 0; i < cut; ) {
  const n = 1 + Math.floor(rand() * 300);
  await feed(lines.slice(i, Math.min(cut, i + n)).filter((_, j) => !late.has(i + j)));
  i += n;
  await midQueries();
  restartMaybe();
  // --race P: two compaction steps of one object interleave (an owner /api/compact while the alarm runs):
  // the manifest compare-and-set must make the loser a no-op
  if (P.race > 0 && rand() < P.race) {
    const t = Math.floor((lines[Math.min(cut, i) - 1]?.ts ?? 0) / 1000) * 1000;
    for (const sl of logs.values()) await Promise.all([sl.compact(t, 1, false, false), sl.compact(t, 1, false, false)]).catch((e) => { if (!(e instanceof Crash)) throw e; });
  }
}
if (late.size) {
  const qs0 = JSON.parse(readFileSync(qf, "utf8"));
  for (const sl of logs.values()) await sl.advanceTo(Math.floor((lines[cut - 1]?.ts ?? 0) / 1000) + 3 * 3_600_000);
  for (const q of qs0) if (logs.has(q.site)) await get(q.site).query(q.site, [q], { useRollups }).then((r) => midSeen.set(q.id, { etag: r.results[0].etag, rows: JSON.stringify(r.results[0].rows) })).catch(() => {});
  for (const sl of logs.values()) evictedBeforeLate += sl.st.meter.fxc_evicted;
  const lateEvs = [...late].sort((a, b) => a - b).map((i) => lines[i]);
  if (!raceQ) await feed(lateEvs);
  // --race-query P: a cold query and a compaction interleave at the query's yield points. The query takes
  // its snapshot with a day sealed; while it yields between block groups, late events for that day arrive
  // and forced steps cut a part and re-seal it (the commits evict the day's entries), then the query
  // stores the blocks it computed from the old segments. Those entries must never be served: the same
  // query is asked again (cache on) and compared with a cache-free answer.
  else for (let i = 0; i < lateEvs.length; i += 10) {
    let j = i + 1;
    while (j < Math.min(lateEvs.length, i + 10) && siteOf(lateEvs[j]) === siteOf(lateEvs[i])) j++;
    const evs = lateEvs.slice(i, j); // a same-site run
    i = j - 10;
    const site = siteOf(evs[0]);
    const cands = qs0.filter((q: any) => q.site === site && q.from <= evs[0].ts && evs[0].ts < q.to);
    if (!logs.has(site) || !cands.length || rand() >= raceQ) {
      await feed(evs);
      continue;
    }
    const q = cands[Math.floor(rand() * cands.length)];
    const sl = get(site);
    (sl.st as any).sql.exec("DELETE FROM fxc");
    sl.st.dropCache();
    let bg: Promise<unknown> = Promise.resolve();
    setTimeout(() => (bg = (async () => { await feed(evs); await sl.compact(undefined, 8, true, false); })()), 0);
    await sl.query(site, [q], { useRollups }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    await bg;
    raceRuns++;
    const days = await sl.st.getDays(site, -1e9, 1e9);
    for (const e of (sl.st as any).sql.exec("SELECT day, segs FROM fxc WHERE idx = 0").toArray()) {
      const r = days.find((x) => x.day === e.day);
      if (!r || !String(e.segs).split(",").every((k) => r.segs.some((g) => g.k === k))) raceStale++;
    }
    try {
      const a = await sl.query(site, [q], { useRollups });
      sl.st.fxcOn = false;
      sl.st.dropCache();
      const b = await sl.query(site, [q], { useRollups });
      if (JSON.stringify(a.results[0].rows) !== JSON.stringify(b.results[0].rows)) raceDiffs++;
    } catch (e: any) {
      if (!/core|query|filter|group|bad|unknown/i.test(String(e?.message))) throw e;
    } finally {
      sl.st.fxcOn = fxcOn;
    }
    // the daily sweep: the stale entries go (the final orphan check expects none)
    await sl.st.maintain(days);
  }
}
let end = Math.floor((lines[cut - 1]?.ts ?? 0) / 1000) + flushMs + 1;
// late events arrive at the virtual clock (hours after the last main event): the liveness deadlines count from there
if (late.size) for (const sl of logs.values()) end = Math.max(end, sl.stats().vnow + flushMs + 1);
for (const sl of logs.values()) await sl.advanceTo(end);
faults = false;
// liveness, with alarms alone (before the owner's forced drain below, which would hide it): T after the
// last event nothing is left in the WAL, and once its UTC day has ended every day is sealed with a day rollup
if (!rest.includes("--no-liveness")) {
  const DAYMS = 86_400_000;
  const live = Math.max(end + cfg.partAgeUs / 1000 + 30 * 60_000, (Math.floor(end / DAYMS) + 1) * DAYMS + cfg.partAgeUs / 1000 + 10 * 60_000);
  // first T + 5 min after the last event (the age trigger alone, if that is still before midnight)
  const t1 = end + cfg.partAgeUs / 1000 + 5 * 60_000;
  if (Math.floor(t1 / DAYMS) === Math.floor(end / DAYMS)) {
    for (const sl of logs.values()) await sl.advanceTo(t1);
    for (const [site, sl] of logs) {
      const s = await sl.st.getState();
      const pend = await sl.st.logPending(s?.body.logPos ?? 0);
      if (pend) throw new Error(`liveness: ${site} still has ${pend} events in the WAL T + 5 min after the last event`);
    }
  }
  for (const sl of logs.values()) await sl.advanceTo(live);
  for (const [site, sl] of logs) {
    const s = await sl.st.getState();
    const pend = await sl.st.logPending(s?.body.logPos ?? 0);
    if (pend) throw new Error(`liveness: ${site} still has ${pend} events in the WAL`);
    for (const r of await sl.st.getDays(null, -1e9, 1e9)) {
      if (r.day >= Math.floor(live / DAYMS)) continue;
      const shards = r.segs.filter((g) => !g.rollupOnly);
      if (!shards.every((g) => g.sealed) || (shards.length > 1 && !currentDayRollup(r))) throw new Error(`liveness: ${site} day ${r.day} not sealed/rolled up by alarms`);
    }
  }
  end = live;
}
const acts: Record<string, number> = {};
for (const sl of logs.values()) {
  for (const [k, v] of Object.entries(sl.acct.steps)) acts[k] = (acts[k] ?? 0) + v;
  await sl.compact(end * 1000, 100_000, true, false);
}
// the tail stays in the WAL: alarms are paused (as /api/test/pause does in the Worker differential)
tailPhase = true;
for (const sl of logs.values()) sl.paused = true;
for (let i = cut; i < lines.length; i += 1000) await feed(lines.slice(i, i + 1000));
end = Math.max(end, Math.floor((lines[lines.length - 1]?.ts ?? 0) / 1000)) + flushMs + 1;
for (const sl of logs.values()) await sl.advanceTo(end);
// --tail-steps K: K compaction steps into the tail, so a WAL row is partly consumed when the queries run
// (records <= logPos still in the open row: every reader must skip them)
const tailSteps = arg("--tail-steps", 0);
if (tailSteps) for (const sl of logs.values()) await sl.compact(end * 1000, tailSteps, false, false);
const t1 = performance.now();

// invariants: every acknowledged event is counted exactly once (segments + WAL tail), nothing else
let acked = 0, lost = 0, counted = 0;
for (const [, sl] of logs) {
  acked += sl.acct.acked;
  lost += sl.acct.lost;
  const st = sl.st;
  const rows = await st.getDays(null, -1e9, 1e9);
  const s = await st.getState();
  counted += rows.reduce((a, r) => a + r.segs.filter((g) => !g.rollupOnly).reduce((b, g) => b + g.n, 0), 0) + (await st.logPending(s?.body.logPos ?? 0));
  const live = new Set(rows.flatMap((r) => r.segs.map((g) => g.k)));
  for (const k of live) if (!(await st.getObject(k, [[0, 1]]))) throw new Error("live object missing: " + k);
  // closed days are sealed with a day rollup once compaction has caught up (not after --tail-steps: mid-compaction by design)
  if (!tailSteps) for (const r of rows.filter((r) => r.day < Math.floor((end * 1000 - 120_000_000) / 86_400_000_000))) {
    const shards = r.segs.filter((g) => !g.rollupOnly);
    if (!shards.every((g) => g.sealed)) throw new Error(`closed day ${r.day} not sealed`);
    if (shards.length > 1 && !currentDayRollup(r)) throw new Error(`closed day ${r.day} has no current day rollup`);
  }
}
if (counted !== acked) throw new Error(`counting invariant: ${counted} counted, ${acked} acknowledged`);
const lossless = lost === 0;
const qs = JSON.parse(readFileSync(qf, "utf8"));
const out: any[] = [];
const paths = { rollupDays: 0, scanDays: 0, mergeDays: 0, fxDays: 0 };
const source = (st: Storage) => {
  if (fxMode === "off") return storageSource(st);
  const s = storageSource(st, core, cfg.codec);
  if (fxMode === "wire")
    s.fx = async (site, items) => {
      const wire = items.map((it) => ({ day: it.day, segs: it.segs.map((g) => g.k), filters: it.filters, k: it.k, open: it.open ? { logPos: it.open.logPos as number, upTo: it.open.upTo ?? (it.open.logPos as number) } : undefined }));
      const r = await serveFx(core, st, site, wire, cfg.codec);
      if (!r) throw new Error("fx: stale");
      return r;
    };
  return s;
};
let cacheDiffs = 0, notSame = 0, staleEtags = 0, wrongSame = 0;
const doRun = async (q: any) => {
  const sl = get(q.site);
  const a = await sl.query(q.site, [q], { useRollups });
  const b = await sl.query(q.site, [q], { useRollups });
  if (JSON.stringify(a.results[0].rows) !== JSON.stringify(b.results[0].rows)) cacheDiffs++;
  const c = await sl.query(q.site, [q], { useRollups, have: [b.results[0].etag] });
  if (!c.results[0].same) notSame++;
  // an etag that does not match the data (an old one from the replay, or none this server ever gave) must get rows
  const old = midSeen.get(q.id)?.etag;
  const d = await sl.query(q.site, [q], { useRollups, have: [old && old !== b.results[0].etag ? old : "0000000000000000"] });
  if (d.results[0].same || JSON.stringify(d.results[0].rows) !== JSON.stringify(b.results[0].rows)) wrongSame++;
  const m = midSeen.get(q.id);
  if (m && m.etag === b.results[0].etag && m.rows !== JSON.stringify(b.results[0].rows)) staleEtags++;
  return { results: b.results, stats: a.stats ?? { fxDays: 0, rollupDays: 0, scanDays: 0, mergeDays: 0 } };
};
for (const q of qs) {
  try {
    const r = fxMode === "do" ? await doRun(q) : await runQueries(core, source(get(q.site).st), [q], { useRollups });
    paths.fxDays += r.stats.fxDays;
    out.push({ id: q.id, rows: r.results[0].rows });
    paths.rollupDays += r.stats.rollupDays;
    paths.scanDays += r.stats.scanDays;
    paths.mergeDays += r.stats.mergeDays;
  } catch (e: any) {
    out.push({ id: q.id, error: String(e.message ?? e) });
  }
}
writeFileSync(outf, JSON.stringify(out));
// --v1 CASES OUT: the dashboard API v1 (src/core/v1.ts) for each case (scripts/v1-ref.mjs gen), in the object, then
// again with the answer's etag (an overview must come back {same: true}) and with a wrong one (must get the
// data); OUT gets [{id, answer|error}] for
// `v1-ref.mjs compare`
let v1NotSame = 0, v1Cases = 0;
if (rest.includes("--v1")) {
  const chBad = channelsCheck(); // the table itself (the reference shares it, so the differential cannot see it)
  if (chBad.length) throw new Error("channels table: " + chBad.join("; "));
  const cases = JSON.parse(readFileSync(sarg("--v1", ""), "utf8"));
  const res: any[] = [];
  for (const c of cases) {
    if (!logs.has(c.site)) get(c.site);
    const sl = get(c.site);
    try {
      const req = c.kind === "overview" ? parseOverview({ ...c.body, now: c.now }, true) : c.kind === "list" ? parseList({ ...c.body, now: c.now }, true) : ({ kind: "realtime", now: c.now } as const);
      const a = await sl.v1(c.site, req, c.tz, c.now);
      if (a.badRequest) throw new Error(a.badRequest);
      res.push({ id: c.id, answer: a });
      if (c.kind === "overview") {
        const b = await sl.v1(c.site, { ...req, have: a.etag } as any, c.tz, c.now);
        if (!b.same || b.etag !== a.etag) v1NotSame++;
        // an out-of-date etag gets the data again
        const w = await sl.v1(c.site, { ...req, have: "0000000000000000" } as any, c.tz, c.now);
        if (w.same || JSON.stringify(w.totals) !== JSON.stringify(a.totals)) v1NotSame++;
      }
    } catch (e: any) {
      res.push({ id: c.id, error: (e instanceof V1Error ? "400 " : "") + String(e?.message ?? e) });
    }
    v1Cases++;
  }
  writeFileSync(sarg("--v1-out", outf + ".v1.json"), JSON.stringify(res));
  // --export N: the raw NDJSON of N case days must add up to v1's totals for that day (distinct
  // visitor ids, pageviews, events) and be in time order: the export decodes the stored records apart from the core
  const nx = +sarg("--export", "0");
  let xBad = 0, xEv = 0;
  // the case days, plus the last 3 days with data of each site (the log tail lives there: records not yet in a segment)
  const xdays: { site: string; tz: string; now: number; day: string }[] = cases.filter((c: any) => c.kind === "overview").slice(0, nx)
    .map((c: any, k: number) => ({ site: c.site, tz: c.tz, now: c.now, day: localDate(c.now - (k % 5) * 86_400e6, c.tz) }));
  if (nx) for (const site of new Set<string>(cases.map((c: any) => c.site))) {
    const c = cases.filter((x: any) => x.site === site).reduce((a: any, b: any) => (b.now > a.now ? b : a));
    const all = await get(site).v1(site, parseOverview({ period: "all", granularity: "day", now: c.now }, true), c.tz, c.now);
    const last = [...all.series].reverse().find((p: any) => p.pageviews || p.events);
    const end = last ? last.t.slice(0, 10) : all.range.to;
    for (let i = 0; i < 3; i++) xdays.push({ site, tz: c.tz, now: c.now, day: localDate(Date.parse(end + "T12:00:00Z") * 1000 - i * 86_400e6, "UTC") });
  }
  for (const c of xdays) {
    const day = c.day;
    const sl = get(c.site);
    const x = await sl.v1(c.site, parseExport(day, String(c.now), true), c.tz, c.now);
    const evs = x.ndjson.split("\n").filter(Boolean).map((l: string) => JSON.parse(l));
    xEv += evs.length;
    const o = await sl.v1(c.site, parseOverview({ from: day, to: day, now: c.now }, true), c.tz, c.now);
    const ok = x.n === evs.length && new Set(evs.map((e: any) => e.visitor)).size === o.totals.visitors && evs.filter((e: any) => e.type === "pageview").length === o.totals.pageviews
      && evs.filter((e: any) => e.type === "event").length === o.totals.events && evs.every((e: any, i: number) => i === 0 || evs[i - 1].ts <= e.ts);
    if (!ok) xBad++;
  }
  if (nx) console.error(JSON.stringify({ export_days: xdays.length, export_events: xEv, export_bad: xBad }));
  if (xBad) throw new Error(`export: ${xBad} of ${xdays.length} days do not add up to the day's totals`);
  if (v1NotSame) throw new Error(`v1: ${v1NotSame} overviews asked again with their etag were not "same" (or a wrong etag was)`);
}
// block cache: every entry was computed from segments that are still live in its day (commit evicts)
let fxc = { entries: 0, rows: 0, bytes: 0, orphans: 0, puts: 0, hits: 0, mem_hits: 0, evicted: 0 };
if (fxMode === "do") {
  for (const [site, sl] of logs) {
    const z = sl.st.fxcSize();
    fxc.entries += z.entries; fxc.rows += z.rows; fxc.bytes += z.bytes;
    fxc.puts += sl.st.meter.fxc_puts; fxc.hits += sl.st.meter.fxc_hits; fxc.mem_hits += sl.st.meter.fxc_mem_hits; fxc.evicted += sl.st.meter.fxc_evicted;
    const rows = await sl.st.getDays(site, -1e9, 1e9);
    for (const e of (sl.st as any).sql.exec("SELECT day, segs FROM fxc WHERE idx = 0").toArray()) {
      const r = rows.find((x) => x.day === e.day);
      if (!r || !String(e.segs).split(",").every((k) => r.segs.some((g) => g.k === k))) fxc.orphans++;
    }
  }
  if (late.size && fxc.evicted === evictedBeforeLate) throw new Error("block cache: late events evicted nothing");
  if (raceQ && !raceStale) throw new Error(`block cache: --race-query ran ${raceRuns} races and none stored a stale block`);
  if (wrongSame) throw new Error(`etags: ${wrongSame} queries sent with an etag that does not match their data were answered "same" or differ`);
  if (raceDiffs) throw new Error(`block cache: ${raceDiffs} answers after a query/compaction race differ from a cache-free answer`);
  if (cacheDiffs || notSame || fxc.orphans || staleEtags) throw new Error(`block cache: ${cacheDiffs} cold/warm diffs, ${notSame} etags not same, ${staleEtags} stale etags, ${fxc.orphans} orphan entries`);
}
const tot: any = { requests: 0, alarms: 0, flushes: 0, set_alarms: 0, wakes: 0, rows_written: 0 };
for (const sl of logs.values()) {
  const s = sl.stats();
  tot.requests += s.requests; tot.alarms += s.alarms; tot.flushes += s.flushes; tot.set_alarms += s.set_alarms; tot.wakes += s.wakes; tot.rows_written += s.sql.rows_written;
}
console.error(JSON.stringify({ variant, lossless, ...(fxMode === "do" ? { fxc, midRuns, ...(raceQ ? { raceRuns, raceStale, raceDiffs } : {}) } : {}), submitted, acked, lost, lost_by_restart: lostByRestart, flush_errors: flushErrors, counted, restarts, crashes, steps: acts, ...tot, ...paths, ingest_compact_ms: Math.round(t1 - t0) }));
