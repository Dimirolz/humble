// How many page views a second, and which part of the program works on them. Several senders, so that they are not the limit.
//   node targets/vps/test/load.mjs [--bin A,B] [--conns 1,64,200] [--secs 6] [--rounds 3] [--cores 1] [--dir /dev/shm] [--env K=V] [--same]
// Several programs take turns in every round. --dir /dev/shm: a disk that costs nothing. --same: every sender one browser.
// --data DIR (from demo.mjs): on a copy of it, and the 30-day dashboard is asked for five times a second meanwhile and after.
// Each connection sends its next view when the last one is confirmed.
// With --country these are filters by one country after the other, the questions worth several cores.
// --rate N: at most N views a second from all connections together, so that some of the machine stays free.
// --wrk: wrk (the program) sends instead, for when the few cores left for the senders are the limit; 1,000 connections and
// more need it. A program may bring its environment: --bin path/humble@TOKIO_WORKER_THREADS=1
import { execFileSync, fork, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BIN, start } from "./server.mjs";

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
const COUNTRIES = "US DE GB FR NL PL GE CA SE IT ES IN".split(" ");
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

if (process.env.LOAD_SENDER) process.once("message", send);
else await main();

function requests(same, seed) {
  let x = seed * 2654435761 >>> 0;
  const rnd = (n) => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) >>> 8) % n, one = (a) => a[rnd(a.length)];
  const agents = [
    () => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${130 + rnd(14)}.0.0.0 Safari/537.36`,
    () => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${16 + rnd(3)}.${rnd(6)} Safari/605.1.15`,
    () => `Mozilla/5.0 (iPhone; CPU iPhone OS ${16 + rnd(3)}_${rnd(6)} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${16 + rnd(3)}.${rnd(6)} Mobile/15E148 Safari/604.1`,
    () => `Mozilla/5.0 (Linux; Android ${10 + rnd(6)}; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${130 + rnd(14)}.0.0.0 Mobile Safari/537.36`,
    () => `Mozilla/5.0 (X11; Linux x86_64; rv:${130 + rnd(14)}.0) Gecko/20100101 Firefox/${130 + rnd(14)}.0`,
  ];
  const from = ["https://www.google.com/", "https://news.ycombinator.com/item?id=1", "https://duckduckgo.com/", "https://www.reddit.com/r/bread/", "android-app://com.google.android.gm/"];
  return Array.from({ length: 5000 }, () => {
    const n = rnd(40), ua = same ? agents[0]().replace(/Chrome\/\d+/, "Chrome/142") : one(agents)();
    const b = JSON.stringify({ d: "bread.example", u: `https://bread.example/posts/note-${n}/`, r: rnd(3) ? null : one(from), s: /iPhone|Android/.test(ua) ? "mobile" : "desktop", t: `Baking note ${n}` });
    const ip = same ? `85.${rnd(200)}.${rnd(256)}.${rnd(8)}` : `${1 + rnd(220)}.${rnd(256)}.${rnd(256)}.${rnd(256)}`;
    return Buffer.from(`POST /_a/api/event HTTP/1.1\r\nHost: bread.example\r\nX-Forwarded-For: ${ip}\r\nUser-Agent: ${ua}\r\nAccept: */*\r\nAccept-Encoding: gzip, deflate, br\r\nAccept-Language: en-US,en;q=0.9\r\nOrigin: https://bread.example\r\nReferer: https://bread.example/posts/note-${n}/\r\nX-Forwarded-Proto: https\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`);
  });
}
async function send({ port, conns, secs, same, seed, gap }) {
  const reqs = requests(same, seed), lat = [];
  let bad = 0, sent = 0, at = 0, on = true;
  const socks = await Promise.all(Array.from({ length: conns }, () => new Promise((ok, no) => { const k = connect(port, "127.0.0.1", () => ok(k)); k.setNoDelay(true), k.on("error", no); })));
  process.send("ready"), await new Promise((r) => process.once("message", r));
  await Promise.all(socks.map((k) => new Promise((done) => {
    let t = 0, due = performance.now() + Math.random() * gap;
    const next = () => { if (on && gap && performance.now() < due) return setTimeout(next, due - performance.now()); due += gap; if (!on) return done(); t = performance.now(), k.write(reqs[at++ % reqs.length]); };
    // an answer to a view is small and comes in one piece
    k.on("data", (d) => { if (d.toString("latin1", 9, 12) !== "202") bad++; if (on) sent++, lat.push(performance.now() - t); next(); });
    k.removeAllListeners("error"), k.on("error", () => (bad++, done())), k.on("close", () => { if (on) bad++; done(); });
    next(), setTimeout(() => (on = false), secs * 1000).unref();
  })));
  const c = process.cpuUsage();
  socks.forEach((k) => k.destroy());
  process.send({ sent, bad, lat, all: at, busy: (c.user + c.system) / 1e6 }, () => process.disconnect()); // not before it is sent
}

/** the same requests from wrk */
async function wrk({ port, conns, secs, same, seed, n }) {
  const dir = mkdtempSync(join(tmpdir(), "humble-wrk-")), lua = join(dir, "s.lua");
  for (let i = 1; i <= n; i++) writeFileSync(join(dir, String(i)), requests(same, seed + i).map((b) => String(b.length).padStart(5) + b).join(""));
  writeFileSync(lua, `local k, reqs, at = 0, {}, 0
function setup(t) k = k + 1; t:set("id", k) end
function init() local f = io.open("${dir}/" .. id); while true do local n = f:read(5); if not n then break end; reqs[#reqs + 1] = f:read(tonumber(n)) end; f:close() end
function request() at = at % #reqs + 1; return reqs[at] end
function done(s, l) local e = s.errors; io.write(string.format('\\n{"sent":%d,"us":%d,"bad":%d,"p50":%f,"p99":%f}\\n', s.requests, s.duration, e.connect + e.read + e.write + e.status + e.timeout, l:percentile(50) / 1000, l:percentile(99) / 1000)) end
`);
  const c = spawn("wrk", ["-t", n, "-c", conns, "-d", secs + "s", "--timeout", "10s", "-s", lua, `http://127.0.0.1:${port}/`], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "", busy = 0;
  c.stdout.on("data", (d) => (out += d));
  const look = setInterval(() => { try { const f = readFileSync(`/proc/${c.pid}/stat`, "utf8").split(") ").pop().split(" "); busy = (+f[11] + +f[12]) / 100; } catch {} }, 100);
  await new Promise((r) => c.on("close", r)), clearInterval(look), rmSync(dir, { recursive: true });
  return { ...JSON.parse(out.trim().split("\n").pop()), busy };
}
/** times a thread went to sleep, times it was pushed off its core */
function switches(pid) {
  const o = [0, 0];
  for (const t of readdirSync(`/proc/${pid}/task`)) {
    try { for (const m of readFileSync(`/proc/${pid}/task/${t}/status`, "utf8").matchAll(/^(non)?voluntary_ctxt_switches:\s+(\d+)/gm)) o[m[1] ? 1 : 0] += +m[2]; } catch {}
  }
  return o;
}

/** CPU seconds by kind of thread: [program, kernel] */
function threads(pid) {
  const o = {};
  for (const t of readdirSync(`/proc/${pid}/task`)) {
    let s;
    try { s = readFileSync(`/proc/${pid}/task/${t}/stat`, "utf8"); } catch { continue; }
    const name = /\((.*)\)/.exec(s)[1], f = s.split(") ").pop().split(" ");
    if (["writer", "maintenance"].includes(name)) o[name] = [+f[11] / 100, +f[12] / 100];
  }
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ");
  o.all = [+f[11] / 100, +f[12] / 100];
  o.requests = o.all.map((x, i) => x - o.writer[i] - o.maintenance[i]); // the kernel rounds each of the many threads down
  return o;
}
function peakOf(pid) { return +/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1] / 1024; }
async function main() {
  const cpuList = () => readFileSync("/sys/fs/cgroup/cpuset.cpus.effective", "utf8").trim().split(",").flatMap((r) => { const [a, b = a] = r.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
  const cores = +arg("cores", 1), secs = +arg("secs", 6), bins = arg("bin", BIN).split(","), same = process.argv.includes("--same"), data = arg("data");
  const env = Object.fromEntries(process.argv.flatMap((a, i) => a === "--env" ? [process.argv[i + 1].split("=")] : []));
  for (const conns of arg("conns", "1,64,200").split(",").map(Number)) {
    const all = new Map(bins.map((b) => [b, []]));
    for (let round = 0; round < +arg("rounds", 3); round++) {
      for (const bin of round % 2 ? [...bins].reverse() : bins) {
        const dir = mkdtempSync(join(arg("dir", tmpdir()), "humble-load-")), port = 8966;
        if (data) cpSync(data, dir, { recursive: true });
        const [path, ...own] = bin.split("@");
        const cpus = cpuList(), mine = cpus.length > cores ? cpus.slice(cores) : cpus; // they change while a container runs
        execFileSync("taskset", ["-acp", mine.join(","), String(process.pid)]);
        const s = await start(port, { bin: path, dir, env: { ...env, ...Object.fromEntries(own.map((x) => x.split("="))) }, test: false, token: "demo-key", cpus: cpus.slice(0, cores), config: { sites: ["bread.example"], tz: "Europe/Berlin" } }), pid = s.child.pid;
        if (process.argv.includes("--wrk")) {
          const c0 = threads(pid), run = wrk({ port, conns, secs, same, seed: round * 10, n: Math.min(conns, mine.length) }), sample = async (ms) => (await new Promise((r) => setTimeout(r, ms)), [switches(pid), performance.now()]);
          const [a, ta] = await sample(secs * 500), [b, tb] = await sample(secs * 350), r = await run, c1 = threads(pid), per = (x) => x * 1e6 / r.sent, views = r.sent / r.us * 1e6;
          all.get(bin).push({ views, us: Object.fromEntries(Object.entries(c1).map(([k, v]) => [k, v.map((x, i) => per(x - (c0[k]?.[i] ?? 0)))])), peak: peakOf(pid), p50: r.p50, p99: r.p99, bad: r.bad, senders: r.busy / secs / mine.length, sw: b.map((x, i) => (x - a[i]) / (tb - ta) * 1000 / views) });
          await s.kill("SIGTERM"), rmSync(dir, { recursive: true, force: true });
          continue;
        }
        const n = Math.min(conns, 3), kids = Array.from({ length: n }, () => fork(fileURLToPath(import.meta.url), { env: { ...process.env, LOAD_SENDER: "1" } }));
        kids.forEach((k, i) => k.send({ port, conns: Math.floor(conns / n) + (i < conns % n ? 1 : 0), secs, same, seed: i + 1 + round * 10, gap: conns * 1000 / +arg("rate", Infinity) }));
        await Promise.all(kids.map((k) => new Promise((r) => k.once("message", r))));
        const c0 = threads(pid), t0 = performance.now(), end = kids.map((k) => new Promise((r) => k.once("message", r)));
        const ask = async (period = "30d", filters) => { const t = performance.now(), r = await fetch(s.url + "/api/v1/overview", { method: "POST", headers: { authorization: "Bearer demo-key" }, body: JSON.stringify({ period, filters }) }), o = await r.json(); return [performance.now() - t, o]; };
        const wait = (ms) => new Promise((r) => setTimeout(r, ms)), during = [], after = [];
        if (data) await ask();
        let busy = true;
        kids.forEach((k) => k.send("go"));
        const asking = data && (async () => { for (; busy; await wait(200)) during.push((await ask("30d", process.argv.includes("--country") ? [{ dim: "country", value: COUNTRIES[during.length % COUNTRIES.length] }] : undefined))[0]); })();
        await wait(secs * 1000 - 50);
        const c1 = threads(pid), dt = (performance.now() - t0) / 1000, r = await Promise.all(end);
        if (data) { busy = false, await asking; for (let i = 0; i < 10; i++) after.push((await ask())[0]), await wait(100); }
        const sent = r.reduce((a, x) => a + x.sent, 0), views = sent / secs, lat = r.flatMap((x) => x.lat).sort((a, b) => a - b);
        const us = Object.fromEntries(Object.entries(c1).map(([k, v]) => [k, v.map((x, i) => (x - (c0[k]?.[i] ?? 0)) / dt / views * 1e6)]));
        all.get(bin).push({ views, us, peak: peakOf(pid), during: med(during), after: med(after), p50: lat[lat.length >> 1], p99: lat[Math.floor(lat.length * 0.99)], bad: r.reduce((a, x) => a + x.bad, 0), senders: Math.max(...r.map((x) => x.busy)) / secs });
        if (arg("check", "1") === "1" && !data) {
          const o = (await ask("7d"))[1], got = o.totals.pageviews + o.dropped.period.total, want = r.reduce((a, x) => a + x.all, 0);
          if (got !== want) console.log(`  WRONG: sent ${want}, shown and dropped ${got}`);
        }
        await s.kill("SIGTERM"), rmSync(dir, { recursive: true, force: true });
      }
    }
    for (const [bin, a] of all) {
      const v = a.map((x) => x.views), m = (f) => med(a.map(f)), cpu = (k) => [0, 1].map((i) => m((x) => x.us[k]?.[i] ?? 0).toFixed(0)).join("+");
      console.log(`${String(conns).padStart(5)} conn  ${bin.split("/").pop().padEnd(18)} ${Math.round(med(v)).toString().padStart(6)} views/s (${v.map(Math.round).sort((x, y) => x - y).join(" ")})  µs/view program+kernel: requests ${cpu("requests")}, writer ${cpu("writer")}, maintenance ${cpu("maintenance")}, all ${cpu("all")} = ${(m((x) => (x.us.all[0] + x.us.all[1]) * x.views) / 1e4).toFixed(0)}% of a core  p50 ${m((x) => x.p50).toFixed(1)} p99 ${m((x) => x.p99).toFixed(1)} ms  ${m((x) => x.peak).toFixed(0)} MB${a[0].sw ? `  switches/view ${[0, 1].map((i) => m((x) => x.sw[i]).toFixed(2)).join("+")}` : ""}  bad ${m((x) => x.bad)}  busiest sender ${(m((x) => x.senders) * 100).toFixed(0)}%${data ? `  dashboard during ${m((x) => x.during).toFixed(0)} (${a.map((x) => Math.round(x.during)).sort((x, y) => x - y).join(" ")}) after ${m((x) => x.after).toFixed(0)} ms` : ""}`);
    }
  }
}
