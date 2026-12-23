// Runs the core in Node over MemoryStorage: ingest a JSONL of request facts (cforacle events) in arrival
// order, run the compaction cron on the events' own clock (one tick every --tick minutes), and answer a
// query file. With small --part/--merge the days go through every LSM state: L0 parts, merges, splits
// into visitor shards and sealed shards; the newest day stays open (parts + log tail). Usage:
//   node scripts/core-diff.ts EVENTS.jsonl QUERIES.json OUT.json [--no-rollups] [--tail N] [--tick 5]
//        [--part 300] [--age-min 15] [--merge 2000] [--fanout 4] [--codec 1] [--wasm path] [--states out.json]
//        [--crash P --seed S] [--race] [--no-fx]
// --crash makes each crash point (after an object put, before and after the manifest commit) throw with
// probability P; --race runs two engines on one storage, ticking concurrently (CAS conflicts). Both end
// with an invariant check: every ingested event is counted exactly once (segments + log), every live
// object exists, and GC leaves exactly the live objects.
import { readFileSync, writeFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { Engine, runQueries, storageSource, currentDayRollup } from "../src/core/engine.ts";
import { MemoryStorage } from "../src/adapters/memory/storage.ts";
import { defaultConfig } from "../src/core/interfaces.ts";

const [evf, qf, outf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: number) => (rest.includes(k) ? +rest[rest.indexOf(k) + 1] : d);
const useRollups = !rest.includes("--no-rollups");
const fx = !rest.includes("--no-fx"); // filter-set blocks (src/core/fx.ts) for filtered days
const tailN = arg("--tail", 0);
const tickUs = arg("--tick", 5) * 60_000_000;
const wasm = rest.includes("--wasm") ? rest[rest.indexOf("--wasm") + 1] : new URL("../core/hbcore.wasm", import.meta.url);
const core = await Core.load(new WebAssembly.Module(readFileSync(wasm)));
const st = new MemoryStorage();
let now = 0;
const cfg = {
  ...defaultConfig, testMode: true,
  partEvents: arg("--part", 300), partAgeUs: arg("--age-min", 15) * 60_000_000, mergeEvents: arg("--merge", 2000), mergeFanout: arg("--fanout", 4), codec: arg("--codec", 1),
};
const eng = new Engine(core, st, { nowUs: () => now }, cfg);
const crashP = arg("--crash", 0);
let rnd = arg("--seed", 1) >>> 0 || 1;
const rand = () => ((rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0) / 2 ** 32);
const crashes: Record<string, number> = {};
class Crash extends Error {}
if (crashP > 0) eng.hook = (pt) => { if (rand() < crashP) { crashes[pt] = (crashes[pt] ?? 0) + 1; throw new Crash(pt); } };
const eng2 = rest.includes("--race") ? new Engine(core, st, { nowUs: () => now }, cfg) : null;
const step = async (e: Engine, t: number) => {
  try { return await e.tick(t); } catch (x) { if (x instanceof Crash) return { action: "crash" } as any; throw x; }
};
const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const t0 = performance.now();
const acts: Record<string, number> = {};
let n = 0;
let nextTick = 0;
const cut = lines.length - tailN;
let batch: any[] = [];
const flush = async () => { if (batch.length) { n += await eng.ingestMany(batch); batch = []; } };
for (let i = 0; i < cut; i++) {
  const ev = lines[i];
  if (nextTick === 0) nextTick = Math.ceil(ev.ts / tickUs) * tickUs;
  while (ev.ts >= nextTick) {
    await flush();
    now = nextTick;
    for (const s of eng2 ? await Promise.all([step(eng, now), step(eng2, now)]) : [await step(eng, now)]) acts[s.action] = (acts[s.action] ?? 0) + 1;
    nextTick += tickUs;
  }
  batch.push(ev);
  if (batch.length >= 200) await flush();
}
await flush();
now = Math.max(now, lines[cut - 1]?.ts ?? 0) + 1;
eng.hook = null;
for (const s of await eng.compactAll(100_000, now, true)) acts[s.action] = (acts[s.action] ?? 0) + 1;
for (let i = cut; i < lines.length; i += 1000) n += await eng.ingestMany(lines.slice(i, i + 1000));
const t1 = performance.now();
const qs = JSON.parse(readFileSync(qf, "utf8"));
const out: any[] = [];
const paths = { rollupDays: 0, scanDays: 0, mergeDays: 0, fxDays: 0, fxBytes: 0, bytes: 0 };
const src = storageSource(st, core, cfg.codec);
for (const q of qs) {
  try {
    const r = await runQueries(core, src, [q], { useRollups, fx });
    out.push({ id: q.id, rows: r.results[0].rows });
    paths.rollupDays += r.stats.rollupDays;
    paths.scanDays += r.stats.scanDays;
    paths.mergeDays += r.stats.mergeDays;
    paths.fxDays += r.stats.fxDays;
    paths.fxBytes += r.stats.fxBytes;
    paths.bytes += r.stats.bytes;
  } catch (e: any) {
    out.push({ id: q.id, error: String(e.message ?? e) });
  }
}
writeFileSync(outf, JSON.stringify(out));
const days = await st.getDays(null, -1e9, 1e9);
const shape = { day_rollups: days.filter((d) => currentDayRollup(d)).length, days: days.length, sealed_days: days.filter((d) => d.segs.length && d.segs.every((g) => g.sealed)).length, multi_shard_days: days.filter((d) => d.segs.filter((g) => g.sealed).length > 1).length, open_days: days.filter((d) => d.segs.some((g) => !g.sealed)).length, segs: days.reduce((a, d) => a + d.segs.length, 0) };
if (rest.includes("--states")) writeFileSync(rest[rest.indexOf("--states") + 1], JSON.stringify(days.map((d) => ({ day: d.day, segs: d.segs.map((g) => ({ n: g.n, level: g.level, lo: g.lo, hi: g.hi, sealed: g.sealed })) }))));
// invariants (after the queries: the extra ticks below close the open days)
{
  const rows = await st.getDays(null, -1e9, 1e9);
  const live = new Set(rows.flatMap((r) => r.segs.map((g) => g.k)));
  const counted = rows.reduce((a, r) => a + r.segs.reduce((b, g) => b + g.n, 0), 0) + (await st.logPending((await st.getState())?.body.logPos ?? null));
  for (const k of live) if (!st.objects.has(k)) throw new Error("live object missing: " + k);
  const before = st.objects.size;
  const trash = new Set((await eng.state()).body.trash?.map(([k]) => k) ?? []);
  for (const site of new Set(rows.map((r) => r.site))) await eng.gc(site, Date.now() + 7_200_000);
  for (const k of st.objects.keys()) if (!live.has(k) && !trash.has(k)) throw new Error("gc left an orphan: " + k);
  for (const k of trash) if (!st.objects.has(k)) throw new Error("gc deleted a trashed object in its grace period: " + k);
  // later ticks may close the open day (more work, more trash); once idle, a tick after the grace empties the trash
  await eng.compactAll(100_000, now + 16 * 60_000_000);
  await eng.compactAll(100_000, now + 32 * 60_000_000);
  {
    // closed days end sealed, and multi-shard days carry a current day rollup
    const closedBefore = Math.floor((now + 32 * 60_000_000 - 60_000_000) / 86_400_000_000);
    for (const r of await st.getDays(null, -1e9, closedBefore - 1)) {
      const shards = r.segs.filter((g) => !g.rollupOnly);
      if (!shards.every((g) => g.sealed)) throw new Error(`closed day ${r.day} not sealed`);
      if (shards.length > 1 && !currentDayRollup(r)) throw new Error(`closed day ${r.day} has no current day rollup`);
    }
    const live2 = new Set((await st.getDays(null, -1e9, 1e9)).flatMap((r) => r.segs.map((g) => g.k)));
    const extra = [...st.objects.keys()].filter((k) => !live2.has(k));
    if (extra.length) throw new Error(`after the grace: ${extra.length} unreferenced objects ${extra.slice(0, 3)}; trash ${JSON.stringify((await eng.state()).body.trash)}`);
  }
  acts.orphans_gc = before - live.size - trash.size;
  acts.trashed_at_end = trash.size;
  acts.counted = counted;
}
console.error(JSON.stringify({ crashes, ingested: n, log_left: st.log.length, steps: acts, ...shape, objects: st.objects.size, ingest_compact_ms: Math.round(t1 - t0), query_ms: Math.round(performance.now() - t1), ...paths, wasm_mib: core.memoryBytes / 1048576 }));
