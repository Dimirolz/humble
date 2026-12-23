// Numbers for the VPS binary: start, memory, the dashboard's latency, events per second on one core.
//   HUMBLE_BIN=… node targets/vps/test/bench.mjs DIR [rounds=30]      DIR from demo.mjs; the server runs on one core, this script on the others
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server.mjs";

const dir = process.argv[2], rounds = +(process.argv[3] ?? 30), H = { authorization: "Bearer demo-key" }, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cpus = readFileSync("/sys/fs/cgroup/cpuset.cpus.effective", "utf8").trim().split(",").flatMap((r) => { const [a, b = a] = r.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
const pin = (pid, list) => execFileSync("taskset", ["-acp", list.join(","), String(pid)]);
const mem = (pid) => Object.fromEntries([...readFileSync(`/proc/${pid}/status`, "utf8").matchAll(/^(VmRSS|VmHWM):\s+(\d+)/gm)].map((m) => [m[1], (+m[2] / 1024).toFixed(1) + " MB"]));
const cpu = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return [+f[11] / 100, +f[12] / 100]; };
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const line = (n, a) => console.log(n.padEnd(46), `p50 ${q(a, 0.5).toFixed(1)} ms, p95 ${q(a, 0.95).toFixed(1)} ms, max ${Math.max(...a).toFixed(1)} ms, n=${a.length}`);
pin(process.pid, cpus.slice(1));

if (dir) {
  const starts = [];
  let s;
  for (let i = 0; i < 5; i++) { await s?.kill(); const t = performance.now(); s = await start(8964, { dir, test: false }); starts.push(performance.now() - t); }
  pin(s.child.pid, cpus.slice(0, 1)), line("start until the first answer (25 ms steps)", starts);
  await sleep(1500), console.log("idle after start".padEnd(46), JSON.stringify(mem(s.child.pid)));
  const post = async (path, body) => { const t = performance.now(), r = await fetch(s.url + path, { method: "POST", headers: H, body: JSON.stringify(body) }), x = await r.text(); if (!r.ok) throw new Error(x); return [performance.now() - t, x]; };
  // a new view before every question, so that no whole answer can come from a cache
  const view = () => fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36" }, body: JSON.stringify({ d: "bread.example", u: "https://bread.example/posts/rye-starter/", s: "desktop" }) });
  for (const [name, body] of [["30 days", { period: "30d" }], ["30 days, one page", { period: "30d", filters: [{ dim: "path", value: "/posts/rye-starter" }] }], ["30 days, one country", { period: "30d", filters: [{ dim: "country", value: "DE" }] }], ["7 days", { period: "7d" }], ["today", { period: "today" }]]) {
    const all = [];
    for (let i = 0; i < rounds; i++) await view(), all.push((await post("/api/v1/overview", body))[0]);
    console.log("first".padEnd(46), all[0].toFixed(1) + " ms"), line(name + ", overview", all.slice(1));
  }
  console.log("after the queries".padEnd(46), JSON.stringify(mem(s.child.pid)));
  console.log("visitors, views in 30 days".padEnd(46), JSON.stringify(JSON.parse((await post("/api/v1/overview", { period: "30d" }))[1]).totals));
  await s.kill();
}

// events: `conns` kept-alive connections, each sends its next view when the last one is confirmed
const tmp = mkdtempSync(join(tmpdir(), "humble-bench-"));
const s = await start(8965, { dir: tmp, test: false, token: "demo-key", config: { sites: ["bread.example"], tz: "Europe/Berlin" } });
pin(s.child.pid, cpus.slice(0, 1));
let total = 0;
for (const conns of [1, 64, 200]) {
  const secs = 8, lat = [];
  let sent = 0, bad = 0;
  const until = performance.now() + secs * 1000, c0 = cpu(s.child.pid), t0 = performance.now();
  await Promise.all(Array.from({ length: conns }, (_, c) => new Promise((done) => {
    const k = connect(8965, "127.0.0.1");
    let i = 0, t = 0, buf = "";
    const next = () => {
      if (performance.now() > until) return k.end(), done();
      const b = JSON.stringify({ d: "bread.example", u: `https://bread.example/posts/note-${(i * 7 + c) % 40}/`, r: i % 3 ? null : "https://www.google.com/", s: "desktop", t: `Baking note ${(i * 7 + c) % 40}` });
      t = performance.now(), i++;
      k.write(`POST /_a/api/event HTTP/1.1\r\nHost: bread.example\r\nX-Forwarded-For: 85.${c & 255}.${(i >> 3) & 255}.${i & 7}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`);
    };
    k.on("data", (d) => { buf += d; const h = buf.indexOf("\r\n\r\n"); if (h < 0) return; const n = +(/content-length: (\d+)/i.exec(buf)?.[1] ?? 0); if (buf.length < h + 4 + n) return; if (!/^HTTP\/1.1 20[02]/.test(buf)) bad++; sent++, lat.push(performance.now() - t), buf = "", next(); });
    k.on("connect", next), k.on("error", () => (bad++, done()));
  })));
  total += sent;
  const dt = (performance.now() - t0) / 1000;
  console.log(`${conns} connections`.padEnd(46), `${Math.round(sent / dt)} views/s for ${dt.toFixed(1)} s, ${cpu(s.child.pid).map((x, i) => ((x - c0[i]) / dt * 100).toFixed(0) + "%").join(" + ")} of the core (program + kernel), not 2xx: ${bad}`), line("   confirmed after", lat);
}
await sleep(2500), console.log("after the views".padEnd(46), JSON.stringify(mem(s.child.pid)));
const o = await (await fetch(s.url + "/api/v1/overview", { method: "POST", headers: H, body: JSON.stringify({ period: "today" }) })).json();
console.log("confirmed = shown + dropped as bots".padEnd(46), `${total} = ${o.totals.pageviews} + ${JSON.stringify(o.dropped.period)}`);
await s.kill(), rmSync(tmp, { recursive: true, force: true });
