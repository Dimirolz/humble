// A Durable Object is stopped at every single write, one after the other: while views come in, while the alarm packs them,
// as days end. At every other one also: only that write fails, and the object lives on. A view whose reply was "ok" is there afterwards, once; one without a reply may be, once.
//   node test/crash-test.mjs [PART]
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { local } from "./local.mjs";

const PARTS = 4, [part] = process.argv.slice(2);
if (part === undefined) {
  const r = await Promise.all(Array.from({ length: PARTS }, (_, i) => new Promise((done) => { const p = spawn(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url), String(i)], { stdio: "inherit" }); p.on("close", done); })));
  process.exit(r.some(Boolean) ? 1 : 0);
}
const NOW = Date.UTC(2026, 11, 20, 9, 30), DAY = 86_400_000, UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const real = Date.now, t0 = real(), log = console.log;
let shift = 0, points = 0, round = 0;
Date.now = () => NOW + shift + real() - t0;
console.log = console.error = () => {}; // the alarm and the stops say much
process.on("unhandledRejection", (e) => { if (e?.message !== "stopped") throw e; });
const bad = [], sleep = () => new Promise((r) => setTimeout(r, 3));
for (let at = +part, more = true, lives = false; more && bad.length < 5; round++) {
  shift = round * 10 * DAY; // the core remembers what it read by site and time
  const w = await local({ SITES: "a.test", MERGE_EVENTS: "40" }), disk = w.disk("a.test");
  let i = 0, dead = false;
  disk.hook = (p, q) => { if (dead || (p !== "sql" || !/^\s*(SELECT|PRAGMA)/i.test(q)) && i++ === at) { dead = !lives; throw new Error("stopped"); } };
  const sent = new Map();
  let id = 0;
  const view = async () => {
    const path = `/p${id++}`;
    sent.set(path, false);
    const r = await w.fetch("/api/event", { method: "POST", body: JSON.stringify({ d: "a.test", u: `https://a.test${path}`, r: "", s: "desktop", t: "T" + (id % 3) }), headers: { "user-agent": UA, "x-test-time": String(Date.now() * 1000), "x-test-ip": `10.0.0.${id % 9}`, "x-test-country": "GE" } });
    if (r.ok && (await r.json()).ok) sent.set(path, true);
  };
  const alarms = async () => { for (let j = 0; j < 40; j++) { const n = await w.alarm("a.test"); if (!n || n > Date.now() + 5000) break; } };
  const revive = async () => { await sleep(); disk.hook = null; w.sleep(); };
  let stopped = false;
  for (let day = 0; day < 6; day++) {
    for (let k = 0; k < 4; k++) {
      await Promise.all(Array.from({ length: 5 }, view)).catch(() => {});
      if (k === 1 && !dead) { shift += 16 * 60_000; await alarms().catch(() => {}); }
      if (dead && !stopped) { stopped = true; await revive(); } // it goes on as if nothing had been
    }
    shift += DAY;
    await alarms().catch(() => {});
    if (dead && !stopped) { stopped = true; await revive(); }
  }
  more = i > at;
  disk.hook = null; // the last packing and the question are not stopped any more
  await alarms();
  await view(); // a stop between the manifest and the log leaves packed rows: the next packing takes them away
  shift += 16 * 60_000;
  await alarms();
  const o = await w.call("/api/v1/list", { site: "a.test", period: "all", dim: "path", filters: [], limit: 1000, now: Date.now() * 1000 });
  const n = new Map(o.rows.map((r) => [r.key, r.pageviews]));
  const lost = [...sent].filter(([p, ok]) => ok && !n.get(p)).map(([p]) => p), twice = [...n].filter(([, x]) => x > 1);
  const left = disk.db.prepare("SELECT COUNT(*) AS n FROM wal JOIN m_state WHERE wal.first + wal.n - 1 <= body ->> '$.logPos'").get().n; // packed, but still in the log
  if (lost.length || twice.length || left || n.size < 100) bad.push({ at, lives, left, lost: lost.slice(0, 5), twice: twice.slice(0, 5), stored: n.size });
  points++;
  lives = !lives && at % (2 * PARTS) < PARTS;
  if (!lives) at += PARTS;
}
log(bad.length || points < 10 ? "FAIL" : "ok  ", `stopped at ${points} writes (part ${+part + 1} of ${PARTS}), one by one: no confirmed view lost, none twice`, bad.length ? JSON.stringify(bad) : "");
process.exit(bad.length ? 1 : 0);
