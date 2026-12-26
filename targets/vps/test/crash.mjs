// Stops the server at every single step it makes on the disk while it takes events, notes and compacts, starts it again
// and compares what is there with what it had confirmed.
//   (cd targets/vps && cargo build --features faults --target-dir target/faults) && node targets/vps/test/crash.mjs [kill|power|full ...] [--from N] [--to N]
// kill: the process dies, a write is half done. power: and all that was not fsynced is gone. full: the disk is full for
// one step, or for a while. Every confirmed event must be there once, a refused one never, one without an answer at most once.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server.mjs";

const bin = process.env.HUMBLE_BIN ?? join(import.meta.dirname, "../target/faults/debug/humble");
const opt = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : +process.argv[i + 1]; };
// the losses are made by the program itself (src/files.rs), so a disk in memory will do
const TMP = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const modes = ["kill", "power", "full"].filter((m) => process.argv.includes(m)), T0 = Date.now();
const NOW = Date.UTC(2026, 10, 13, 10) * 1000, D = 86_400_000_000, UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const H = { authorization: "Bearer test-token" };
const LATER = NOW + 3 * D; // the days are over and their salts may go
const DAYS = ["2026-11-11", "2026-11-12", "2026-11-13"];

/** sends the work; `log` gets what the server confirmed */
async function work(s, log) {
  let id = 0, dead = false, salt = 0;
  const hit = async (day, agent) => {
    const n = ++id, ev = { id: n, ip: `10.0.0.${n % 9}`, day, salt, agent, ok: null };
    log.events.push(ev);
    try {
      const r = await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": UA, "x-test-time": String(NOW - day * D + n * 1000), "x-test-ip": ev.ip, "x-test-country": "DE" }, body: JSON.stringify({ d: "a.test", u: `https://a.test/${agent ? "agent" : n}`, s: "desktop", t: "T" + n, ...(agent ? { w: 1 } : {}) }) });
      ev.ok = (await r.json()).ok;
    } catch { dead = true; }
  };
  const note = async (text) => {
    const n = { text, ok: null };
    log.notes.push(n);
    try { n.ok = (await fetch(s.url + "/api/v1/annotations?site=a.test", { method: "POST", headers: H, body: JSON.stringify({ date: "2026-11-12", text }) })).ok; } catch { dead = true; }
  };
  // all salts, however long the disk is full: then the same visitor is a new one
  const drop = async () => { for (let i = 0; i < 200 && !dead; i++) try { if ((await fetch(`${s.url}/api/test/salts?site=a.test&now=${LATER}`, { method: "POST", headers: H })).ok) return salt++; } catch { dead = true; } };
  const compact = async (n, now = NOW) => { for (let i = 0; i < n && !dead; i++) try { const r = await (await fetch(`${s.url}/api/compact?site=a.test&force=1&now=${now}`, { method: "POST", headers: H })).json(); if (r.more === false) break; } catch { dead = true; } };
  const some = async (n, day) => { for (let i = 0; i < n && !dead; i += 3) await Promise.all([hit(day), hit(day), hit(day)]); };
  await some(6, 1), await hit(1, true), await note("one"), await compact(2);
  await some(18, 1), await some(6, 2), await compact(30);
  await some(6, 0), await hit(0, true), await note("two"), await compact(1), await some(3, 1), await compact(30), await some(3, 0);
  await compact(30, LATER), await drop(), await compact(2, LATER), await some(6, 1), await compact(30, LATER), await some(3, 2);
}
/** what is stored against what was confirmed; returns the mistakes */
async function check(s, log) {
  const bad = [], get = async (p, b) => { const r = await fetch(s.url + p, b ? { method: "POST", headers: H, body: JSON.stringify(b) } : { headers: H }); if (!r.ok) throw new Error(p + ": " + r.status + " " + (await r.text())); return r; };
  const seen = new Map();
  for (const d of DAYS) for (const l of (await (await get(`/api/v1/export?site=a.test&day=${d}`)).text()).split("\n").filter(Boolean)) { const k = +JSON.parse(l).path.slice(1); seen.set(k, (seen.get(k) ?? 0) + 1); }
  const views = log.events.filter((e) => !e.agent);
  for (const e of views) {
    const n = seen.get(e.id) ?? 0;
    if (n > 1 || (e.ok === true && n !== 1) || (e.ok === false && n !== 0)) bad.push(`event ${e.id} (answer ${e.ok}) is there ${n} times`);
  }
  const o = await (await get("/api/v1/overview", { site: "a.test", from: DAYS[0], to: DAYS[2], now: NOW })).json();
  const there = views.filter((e) => seen.has(e.id));
  if (o.totals.pageviews !== there.length) bad.push(`the dashboard counts ${o.totals.pageviews} views, the export has ${there.length}`);
  const people = new Set(there.map((e) => `${e.day} ${e.salt} ${e.ip}`)).size;
  if (o.totals.visitors !== people) bad.push(`${o.totals.visitors} visitors instead of ${people}`);
  const ag = log.events.filter((e) => e.agent), sure = ag.filter((e) => e.ok).length, most = ag.filter((e) => e.ok !== false).length;
  if (o.agents.hits < sure || o.agents.hits > most) bad.push(`${o.agents.hits} agent hits instead of ${sure}..${most}`);
  const notes = (await (await get("/api/v1/annotations?site=a.test&from=2026-11-01&to=2026-11-30")).json()).annotations.map((n) => n.text);
  for (const n of log.notes) { const c = notes.filter((t) => t === n.text).length; if (c > 1 || (n.ok === true && !c) || (n.ok === false && c)) bad.push(`note ${n.text} (answer ${n.ok}) is there ${c} times`); }
  return bad;
}
const env = (f, dir) => ({ HUMBLE_FAULT: f, HUMBLE_M: "12", HUMBLE_FAULT_COUNT: join(dir, "../" + dir.split("/").at(-1) + ".n") });
async function one(port, mode, n, len = 1) {
  const dir = mkdtempSync(join(TMP, "humble-crash-")), log = { events: [], notes: [] };
  const go = (f, o = {}) => start(port, { bin, dir, env: env(f, dir), mayFail: true, ...o });
  const bad = [], add = (w, b) => bad.push(...b.map((x) => w + ": " + x));
  let s = await go(mode === "count" ? "count:0" : `${mode}:${n}:${len}`), hit = false;
  if (s.up) await work(s, log);
  if (mode === "full" && s.up) add("while running", await check(s, log).catch((e) => [e.message]));
  hit = s.child.exitCode !== null || s.child.signalCode !== null || !s.up || mode === "full";
  await s.kill();
  if (mode === "count") hit = +readFileSync(env("", dir).HUMBLE_FAULT_COUNT, "utf8");
  else {
    // it also dies once while it repairs
    s = await go(`${mode === "full" ? "kill" : mode}:${(n % 5) + 1}`), await s.kill();
    s = await go("");
    if (!s.up) bad.push("does not start: " + s.out().slice(0, 300));
    else {
      add("after the restart", await check(s, log).catch((e) => [e.message]));
      for (let i = 0; i < 40; i++) if (!(await (await fetch(`${s.url}/api/compact?site=a.test&force=1&now=${LATER}`, { method: "POST", headers: H })).json()).more) break;
      add("compacted after it", await check(s, log).catch((e) => [e.message]));
    }
    await s.kill();
  }
  if (!bad.length || process.env.KEEP !== "1") rmSync(dir, { recursive: true, force: true });
  rmSync(env("", dir).HUMBLE_FAULT_COUNT, { force: true });
  return { n, len, hit, bad, dir, confirmed: log.events.filter((e) => e.ok).length };
}
const steps = (await one(8900, "count", 0)).hit;
console.log(`the work takes ${steps} steps on the disk`);
let fail = 0;
for (const mode of modes.length ? modes : ["kill", "power", "full"]) {
  const jobs = [];
  for (let n = opt("from", 1); n <= opt("to", steps + 3); n++) { jobs.push([n, 1]); if (mode === "full" && n % 3 === 0) jobs.push([n, 40]); }
  let hits = 0, runs = 0;
  await Promise.all(Array.from({ length: Math.min(6, availableParallelism() + 1) }, async (_, w) => {
    for (let j; (j = jobs.shift()); ) {
      const r = await one(8901 + w, mode, ...j).catch((e) => ({ n: j[0], len: j[1], bad: ["the test itself: " + e.message] }));
      runs++, (hits += !!r.hit);
      if (r.bad.length) { fail++; if (fail < 12) console.log(`FAIL ${mode} at step ${r.n} (${r.len}) ${r.dir}: ${r.bad.slice(0, 4).join("; ")}`); }
    }
  }));
  console.log(`${mode}: ${runs} runs, ${hits} hit; ${((Date.now() - T0) / 1000).toFixed(0)} s`);
}
console.log(fail ? `FAIL: ${fail} runs with mistakes` : "ok: nothing confirmed was lost or counted twice");
process.exit(fail ? 1 : 0);
