// Replays a cforacle events JSONL into a test-mode Worker on the events' own clock, like core-diff.ts:
// bulk ingest in arrival order, one POST /api/compact?now=T (one cron step) every --tick minutes, then
// drain; the last --tail events are ingested after the drain and stay in the D1 log. Run the Worker with
// small PART_EVENTS/MERGE_EVENTS to put days through parts, merges, splits and seals.
//   node scripts/worker-load.ts URL EVENTS.jsonl [--token test-token] [--tick 30] [--tail N] [--steps 1] [--log ticks.jsonl]
// --log: one line per tick (action, core ms, D1 rows, R2 ops) and per bulk ingest (rows written).
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";

const [url, evf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const token = arg("--token", "test-token");
const tickUs = +arg("--tick", "30") * 60_000_000;
const tailN = +arg("--tail", "0");
const steps = +arg("--steps", "1");
const logf = rest.includes("--log") ? rest[rest.indexOf("--log") + 1] : "";
if (logf) writeFileSync(logf, "");
const log = (x: unknown) => logf && appendFileSync(logf, JSON.stringify(x) + "\n");
const H = { authorization: "Bearer " + token, "content-type": "application/json" };
const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean);
const acts: Record<string, number> = {};
const meter = { rows_read: 0, rows_written: 0, r2_a: 0, r2_b: 0, core_ms: 0, max_core_ms: 0 };
async function post(path: string, body?: string) {
  for (let i = 0; ; i++) {
    const r = await fetch(url + path, { method: "POST", headers: H, body });
    const t = await r.text();
    if (r.ok) {
      const m = JSON.parse(r.headers.get("x-meter") ?? "{}");
      for (const k of ["rows_read", "rows_written", "r2_a", "r2_b"] as const) meter[k] += m[k] ?? 0;
      return { j: JSON.parse(t), m };
    }
    if (i >= 3) throw new Error(`${path}: ${r.status} ${t}`);
    await new Promise((res) => setTimeout(res, 500));
  }
}
async function tick(now: number, force = false) {
  const { j, m } = await post(`/api/compact?now=${now}&steps=${steps}${force ? "&force=1" : ""}`);
  acts[j.action] = (acts[j.action] ?? 0) + 1;
  log({ k: "tick", now, action: j.action, events: j.events, outputs: j.outputs, bytesOut: j.bytesOut, core_ms: m.core_ms, rows_read: m.rows_read, rows_written: m.rows_written, r2_a: m.r2_a, r2_b: m.r2_b });
  meter.core_ms += m.core_ms ?? 0;
  meter.max_core_ms = Math.max(meter.max_core_ms, m.core_ms ?? 0);
  return j;
}
const t0 = Date.now();
const cut = lines.length - tailN;
let batch: string[] = [];
let next = 0, now = 0;
const flush = async () => {
  if (!batch.length) return;
  const { m } = await post("/api/test/bulk", "[" + batch.join(",") + "]");
  log({ k: "bulk", now, n: batch.length, rows_read: m.rows_read, rows_written: m.rows_written });
  batch = [];
};
for (let i = 0; i < cut; i++) {
  const ts = JSON.parse(lines[i]).ts;
  if (!next) next = Math.ceil(ts / tickUs) * tickUs;
  while (ts >= next) {
    await flush();
    now = next;
    await tick(now);
    next += tickUs;
  }
  batch.push(lines[i]);
  if (batch.length >= 200) await flush();
}
await flush();
now = Math.max(now, JSON.parse(lines[cut - 1]).ts) + 1;
for (let i = 0; i < 100_000; i++) {
  const j = await tick(now, true);
  if (j.action === "idle" || j.more === false) break; // v0.1 Workers report only `more`
}
for (let i = cut; i < lines.length; i += 200) { batch = lines.slice(i, i + 200); await flush(); }
console.log(JSON.stringify({ events: lines.length, tail: tailN, steps: acts, ...meter, seconds: (Date.now() - t0) / 1000 }));
