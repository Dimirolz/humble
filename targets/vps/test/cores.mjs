// The dashboard on 1, 2, 3, 4 cores: how long each kind of question takes, and the most memory. Several builds take turns.
//   node targets/vps/test/cores.mjs DIR [--bin A,B] [--cores 1,2,3,4] [--rounds 3] [--reps 6] [--now µs] [--ask 30d,country]
// DIR: from demo.mjs, or the "humble" folder duckdb.mjs made (then --now 1796079599999999 --country AC). It is copied.
// Every round starts the server anew: "first" is a question it was never asked. Before every question comes a new view.
// All builds and numbers of cores must give the same answers, else it says so and fails.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIN, start } from "./server.mjs";

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
// they change while a container runs
const cpuList = () => readFileSync("/sys/fs/cgroup/cpuset.cpus.effective", "utf8").trim().split(",").flatMap((r) => { const [a, b = a] = r.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1], sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bins = arg("bin", BIN).split(","), cores = arg("cores", "1,2,3,4").split(",").map(Number).filter((n) => n <= cpuList().length), now = +arg("now", Date.now() * 1000);
const country = [{ dim: "country", value: arg("country", "DE") }], page = [{ dim: "path", value: arg("page", "/posts/rye-starter") }];
const ASK = { "30d": { period: "30d", rt: true }, country: { period: "30d", filters: country }, page: { period: "30d", filters: page }, "12mo": { period: "12mo" }, today: { period: "today" } };
const asks = arg("ask", "30d,country,12mo,today").split(","), H = { authorization: "Bearer demo-key", "accept-encoding": "gzip" };
const dir = mkdtempSync(join(tmpdir(), "humble-cores-")), res = new Map(), answers = new Map();
let differ = 0;

for (let round = 0; round < +arg("rounds", 3); round++) for (const n of cores) for (const bin of round % 2 ? [...bins].reverse() : bins) {
  rmSync(dir, { recursive: true, force: true }), cpSync(process.argv[2], dir, { recursive: true });
  const cpus = cpuList();
  if (n < cpus.length) execFileSync("taskset", ["-acp", cpus.slice(n).join(","), String(process.pid)]);
  const s = await start(8967, { bin, dir, cpus: cpus.slice(0, n) }), r = res.get(`${n} ${bin}`) ?? { mem: [] };
  res.set(`${n} ${bin}`, r);
  let views = 0;
  for (const name of asks) for (let i = 0; i <= +arg("reps", 6); i++) {
    await fetch(s.url + "/api/event", { method: "POST", headers: { "x-test-time": String(now - 1e6), "x-test-ip": `10.200.0.${++views % 200}`, "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36" }, body: JSON.stringify({ d: "bread.example", u: "https://bread.example/posts/rye-starter/", s: "desktop" }) });
    const t = performance.now(), a = await (await fetch(`${s.url}/api/v1/overview?now=${now}`, { method: "POST", headers: H, body: JSON.stringify(ASK[name]) })).text(), ms = performance.now() - t;
    (r[`${name} ${i ? "again" : "first"}`] ??= []).push(ms);
    // names of stored objects are random, and with them the etag
    const sum = createHash("sha256").update(a.replace(/"etag":"[^"]*"/g, "")).digest("hex"), was = answers.get(`${name} ${i}`) ?? sum;
    if (sum !== was || !a.includes('"totals"')) differ++, console.log(`DIFFERENT: ${name} ${i}, ${n} cores, ${bin}: ${a.slice(0, 200)}`);
    answers.set(`${name} ${i}`, was);
    await sleep(5);
  }
  r.mem.push(+/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${s.child.pid}/status`, "utf8"))[1] / 1024);
  await s.kill("SIGTERM");
}
rmSync(dir, { recursive: true, force: true });
const keys = asks.flatMap((a) => [`${a} first`, `${a} again`]);
console.log("ms, median (least-most)".padEnd(24) + keys.map((k) => k.padStart(18)).join("") + "   most memory");
for (const [k, r] of [...res].sort()) {
  const f = (a) => `${med(a).toFixed(0)} (${Math.min(...a).toFixed(0)}-${Math.max(...a).toFixed(0)})`;
  console.log(k.split("/").pop().padStart(16).padStart(k.includes("/") ? 1 : 0).replace(/^/, `${k[0]} cores `).padEnd(24) + keys.map((x) => f(r[x]).padStart(18)).join("") + `   ${med(r.mem).toFixed(0)} MB`);
}
console.log(differ ? `${differ} answers differ` : `the same answers: ${answers.size} questions, ${res.size} times ${arg("rounds", 3)} runs`);
process.exit(differ ? 1 : 0);
