// What waiting costs: memory after the start, after some work, and with many silent open connections.
//   node targets/vps/test/idle.mjs [--bin A,B@K=V] [--conns 5000]     more than 512 need a build with a larger MAX_CONNS (src/http.rs)
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { BIN, start } from "./server.mjs";
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms)), N = +arg("conns", 5000), H = { authorization: "Bearer test-token" };
const body = '{"d":"a.test","u":"https://a.test/1","s":"desktop"}';
const view = "POST /_a/api/event HTTP/1.1\r\nHost: a.test\r\nX-Forwarded-For: 85.1.2.3\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36\r\nContent-Length: " + body.length + "\r\n\r\n" + body;
for (const bin of arg("bin", BIN).split(",")) {
  const [path, ...own] = bin.split("@"), s = await start(8967, { bin: path, test: false, env: Object.fromEntries(own.map((x) => x.split("="))) });
  const mb = () => (/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.child.pid}/status`, "utf8"))[1] / 1024).toFixed(1).padStart(6), out = {};
  const threads = () => readdirSync(`/proc/${s.child.pid}/task`).length;
  await wait(2500), out.start = mb();
  const socks = await Promise.all(Array.from({ length: N }, () => new Promise((ok, no) => { const k = connect(8967, "127.0.0.1", () => ok(k)); k.on("error", no); })));
  await wait(1500), out.silent = mb(), out.threads = threads();
  let answers = 0;
  for (let i = 0; i < N; i += 250) await Promise.all(socks.slice(i, i + 250).map((k) => new Promise((r) => { k.once("data", (d) => { if (String(d).includes(" 202 ")) answers++; r(); }), k.once("close", r), k.write(view); })));
  await wait(3500), out["silent after a view each"] = mb();
  socks.forEach((k) => k.destroy()), await wait(12000), out["10 s after they left"] = mb();
  console.log(bin.split("/").pop().padEnd(22), Object.entries(out).map(([k, v]) => `${k} ${v}`).join(", "), answers === N ? "" : `ANSWERS ${answers}`);
  await s.kill(), rmSync(s.dir, { recursive: true, force: true });
}
