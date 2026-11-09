// Cost replay for the DO log mode: streams a cforacle events JSONL into a test-mode Worker running with
// VIRTUAL_TIME=1 (/api/test/bulk replays the requests on their own clock inside the site's DO: group
// commits, alarms with one compaction step each, hibernation after 10 s idle), and at each UTC midnight
// of the event clock reads and resets the object's counters. One JSON line per day: billed DO requests,
// rows read and written from the SQL cursors (+ setAlarm writes), flushes, alarms, wakes, billed
// duration (union of request lifetimes, for several fixed per-request costs g), step CPU.
//   node scripts/do-load.ts URL EVENTS.jsonl OUT.jsonl [--site site-a] [--batch 1000] [--token test-token]
import { createReadStream, writeFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [url, evf, outf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const site = arg("--site", "site-a");
const batchN = +arg("--batch", "1000");
const H = { authorization: "Bearer " + arg("--token", "test-token"), "content-type": "application/json" };
const DAY = 86_400_000;
writeFileSync(outf, "");
async function call(path: string, body?: string, method = body ? "POST" : "GET") {
  for (let i = 0; ; i++) {
    const r = await fetch(url + path, { method, headers: H, body });
    const t = await r.text();
    if (r.ok) return JSON.parse(t);
    if (i >= 3) throw new Error(`${path}: ${r.status} ${t.slice(0, 300)}`);
    await new Promise((res) => setTimeout(res, 1000));
  }
}
let batch: string[] = [];
let arrival = 0, day = -1, dayEvents = 0, dayPv = 0, total = 0;
const t0 = Date.now();
const flush = async () => {
  if (!batch.length) return;
  await call("/api/test/bulk", "[" + batch.join(",") + "]");
  batch = [];
};
const closeDay = async (d: number) => {
  await flush();
  await call(`/api/test/advance?site=${encodeURIComponent(site)}&t=${(d + 1) * DAY}`, undefined, "POST");
  const s = await call(`/api/test/stats?site=${encodeURIComponent(site)}&reset=1&gates=0,2,5,10,25,50`);
  appendFileSync(outf, JSON.stringify({ day: d, events: dayEvents, pageviews: dayPv, ...s }) + "\n");
  console.error(`day ${d}: ${dayEvents} ev, ${s.requests} req, ${s.sql.rows_written}+${s.set_alarms} w, ${s.sql.rows_read} r, active ${s.active_ms["0"]} ms, ${Math.round((Date.now() - t0) / 1000)} s`);
  dayEvents = 0;
  dayPv = 0;
};
const rl = createInterface({ input: createReadStream(evf), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line) continue;
  const ts = +/"ts":(\d+)/.exec(line)![1];
  arrival = Math.max(arrival, Math.floor(ts / 1000));
  const d = Math.floor(arrival / DAY);
  if (day === -1) day = d;
  while (d > day) {
    await closeDay(day);
    day++;
  }
  batch.push(line);
  dayEvents++;
  total++;
  if (!line.includes('\\"n\\"')) dayPv++;
  if (batch.length >= batchN) await flush();
}
await closeDay(day);
console.error(JSON.stringify({ total, seconds: Math.round((Date.now() - t0) / 1000) }));
