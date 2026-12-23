// Real-time check of the duration accounting: replays a window of events at their real spacing through
// POST /api/event (a Worker in DO mode WITHOUT virtual time: real timers, real group commits, real
// alarms), then compares the object's own measured billed time (union of request lifetimes, Date.now()
// inside the DO) with what the virtual-time policy (SiteLog over node:sqlite) computes for the very same
// send instants. Usage:
//   node scripts/do-realtime.ts URL EVENTS.jsonl --start-ts US --minutes M [--speed 1] [--site site-a]
import { readFileSync } from "node:fs";
import { Core } from "../src/core/wasm.ts";
import { defaultConfig } from "../src/core/interfaces.ts";
import { SiteLog } from "../src/adapters/do/sitelog.ts";
import { NodeSql } from "./node-sql.ts";

process.removeAllListeners("warning");
const [url, evf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const site = arg("--site", "site-a");
const start = +arg("--start-ts", "0");
const minutes = +arg("--minutes", "10");
const speed = +arg("--speed", "1");
const flushMs = +arg("--flush-ms", "1000");
const H = { authorization: "Bearer test-token" };
const items = readFileSync(evf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((e) => e.ts >= start && e.ts < start + minutes * 60e6 && JSON.parse(e.body).d === site).sort((a, b) => a.ts - b.ts);
console.error(`${items.length} events over ${minutes} min (${(items.length / minutes / 60).toFixed(2)}/s)`);
await fetch(`${url}/api/test/stats?site=${site}&reset=1`, { headers: H });
const t0 = Date.now() + 500;
const sent: number[] = [];
const lat: number[] = [];
const iv: [number, number][] = [];
let fails = 0;
await Promise.all(items.map(async (e) => {
  const at = t0 + (e.ts - start) / 1000 / speed;
  await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
  const s = Date.now();
  sent.push(s);
  const r = await fetch(url + "/api/event", { method: "POST", body: e.body, headers: { "user-agent": e.ua, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country, "x-test-city": e.city } });
  const j = (await r.json()) as any;
  if (!j.ok) fails++;
  lat.push(Date.now() - s);
  iv.push([s, Date.now()]);
}));
await new Promise((r) => setTimeout(r, 1500));
// the object's in-memory counters do not survive hibernation (a new instance after 10 s idle), so the
// real billed time is taken from the client side: the union of request lifetimes as the client saw them
// (an upper bound: it adds the Worker and the local network, a few ms per request)
iv.sort((a, b) => a[0] - b[0]);
let clientUnion = 0, ce = -Infinity;
for (const [a, b] of iv) {
  if (a > ce) { clientUnion += b - a; ce = b; } else if (b > ce) { clientUnion += b - ce; ce = b; }
}
const real = await (await fetch(`${url}/api/test/stats?site=${site}&gates=0`, { headers: H })).json() as any;
// the same send instants through the virtual-time policy
const core = await Core.load(new WebAssembly.Module(readFileSync(new URL("../core/hbcore.wasm", import.meta.url))));
const sql = new NodeSql();
const sl = new SiteLog(core, sql, site, { ...defaultConfig, testMode: true }, { chunk: 1e6, walRowEvents: 2000, walRowBytes: 1e6, transaction: (f) => sql.transaction(f) }, { flushMs, stepGapMs: 1000, virtual: true }, { nowMs: () => 0, setAlarm: () => {}, timer: () => {} });
sent.sort((a, b) => a - b);
for (let i = 0; i < items.length; i++) await sl.bulk([{ ...items[i], ts: sent[i] * 1000 }]);
await sl.advanceTo(sent[sent.length - 1] + flushMs + 1);
const virt = sl.stats([0, 2, 5]);
lat.sort((a, b) => a - b);
const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
console.log(JSON.stringify({
  events: items.length, fails, per_s: +(items.length / minutes / 60).toFixed(3),
  client_union_ms: clientUnion,
  real_object_counters_since_last_wake: { born: real.born, active_ms: real.active_ms["0"], flushes: real.flushes, immediate: real.immediate_flushes, max_batch: real.max_batch, rows_written: real.sql.rows_written, set_alarms: real.set_alarms, alarms: real.alarms, requests: real.requests },
  virtual: { active_ms: virt.active_ms, flushes: virt.flushes, immediate: virt.immediate_flushes, max_batch: virt.max_batch },
  client_latency_ms: { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: lat[lat.length - 1] },
}));
