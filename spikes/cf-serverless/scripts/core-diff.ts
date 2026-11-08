// Runs the core in Node over MemoryStorage: bulk-ingest a JSONL of request facts (cforacle events),
// compact every N events, answer a query file. Usage:
//   node scripts/core-diff.ts EVENTS.jsonl QUERIES.json OUT.json [--compact-every 20000] [--no-rollups] [--tail N]
import { readFileSync, writeFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { Engine, runQueries, storageSource } from "../src/core/engine.ts";
import { MemoryStorage } from "../src/adapters/memory/storage.ts";

const [evf, qf, outf, ...rest] = process.argv.slice(2);
const every = +(rest[rest.indexOf("--compact-every") + 1] || 0) || 20000;
const useRollups = !rest.includes("--no-rollups");
const tailN = rest.includes("--tail") ? +rest[rest.indexOf("--tail") + 1] : 0;
const core = await Core.load(new WebAssembly.Module(readFileSync(new URL("../core/hbcore.wasm", import.meta.url))));
const st = new MemoryStorage();
const eng = new Engine(core, st, { nowUs: () => Date.now() * 1000 }, {
  sites: null, ownerToken: "", tz: "UTC", publicDashboard: false, compactBatch: 50000, lazyCompactEvery: 0, compactOnQuery: false, saltGraceDays: 2, testMode: true,
});
const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean);
const t0 = performance.now();
let batch: any[] = [];
let n = 0;
for (let i = 0; i < lines.length; i++) {
  batch.push(JSON.parse(lines[i]));
  if (batch.length === 1000 || i === lines.length - 1) {
    n += await eng.ingestMany(batch);
    batch = [];
  }
  const left = lines.length - 1 - i;
  if ((i + 1) % every === 0 && left > tailN) await eng.compactAll();
}
if (tailN === 0) await eng.compactAll();
const t1 = performance.now();
const qs = JSON.parse(readFileSync(qf, "utf8"));
const out: any[] = [];
const paths = { rollupDays: 0, scanDays: 0, mergeDays: 0, bytes: 0 };
const src = storageSource(st);
for (const q of qs) {
  try {
    const r = await runQueries(core, src, [q], { useRollups });
    out.push({ id: q.id, rows: r.results[0].rows });
    paths.rollupDays += r.stats.rollupDays;
    paths.scanDays += r.stats.scanDays;
    paths.mergeDays += r.stats.mergeDays;
    paths.bytes += r.stats.bytes;
  } catch (e: any) {
    out.push({ id: q.id, error: String(e.message ?? e) });
  }
}
writeFileSync(outf, JSON.stringify(out));
console.error(JSON.stringify({ ingested: n, log_left: st.log.length, ingest_compact_ms: Math.round(t1 - t0), query_ms: Math.round(performance.now() - t1), blobs: st.blobs.size, core_calls: core.calls, ...paths, wasm_mib: core.memoryBytes / 1048576 }));
