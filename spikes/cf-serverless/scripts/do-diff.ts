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
// resolved against the object's own manifest and WAL), "local" = computed by the reader, "off"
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
const cut = lines.length - tailN;
for (let i = 0; i < cut; ) {
  const n = 1 + Math.floor(rand() * 300);
  await feed(lines.slice(i, Math.min(cut, i + n)));
  i += n;
  restartMaybe();
  // --race P: two compaction steps of one object interleave (an owner /api/compact while the alarm runs):
  // the manifest compare-and-set must make the loser a no-op
  if (P.race > 0 && rand() < P.race) {
    const t = Math.floor((lines[Math.min(cut, i) - 1]?.ts ?? 0) / 1000) * 1000;
    for (const sl of logs.values()) await Promise.all([sl.compact(t, 1, false, false), sl.compact(t, 1, false, false)]).catch((e) => { if (!(e instanceof Crash)) throw e; });
  }
}
let end = Math.floor((lines[cut - 1]?.ts ?? 0) / 1000) + flushMs + 1;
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
for (const q of qs) {
  try {
    const r = await runQueries(core, source(get(q.site).st), [q], { useRollups });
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
const tot: any = { requests: 0, alarms: 0, flushes: 0, set_alarms: 0, wakes: 0, rows_written: 0 };
for (const sl of logs.values()) {
  const s = sl.stats();
  tot.requests += s.requests; tot.alarms += s.alarms; tot.flushes += s.flushes; tot.set_alarms += s.set_alarms; tot.wakes += s.wakes; tot.rows_written += s.sql.rows_written;
}
console.error(JSON.stringify({ variant, lossless, submitted, acked, lost, lost_by_restart: lostByRestart, flush_errors: flushErrors, counted, restarts, crashes, steps: acts, ...tot, ...paths, ingest_compact_ms: Math.round(t1 - t0) }));
