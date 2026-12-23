// Broken and random HTTP against the VPS binary: it must answer 4xx or close, never 500, never stop.
//   node targets/vps/test/fuzz.mjs [requests=20000] [seed=1]
import { rmSync } from "node:fs";
import { connect } from "node:net";
import { start } from "./server.mjs";
let r = +(process.argv[3] ?? 1);
const rnd = (n) => (r = (Math.imul(r, 1103515245) + 12345) >>> 0, Math.floor((r >>> 8) / 2 ** 24 * n)), pick = (a) => a[rnd(a.length)];
const s = await start(8968, { test: false }), N = +(process.argv[2] ?? 20000), seen = {};
const J = { d: "a.test", u: "https://a.test/x", s: "desktop" };
const body = JSON.stringify(J), post = (p, b, h = "") => `POST ${p} HTTP/1.1\r\nHost: a.test\r\n${h}Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`;
const auth = "Authorization: Bearer test-token\r\n", ov = JSON.stringify({ period: "7d", filters: [{ dim: "path", value: "/x" }] });
const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: { site: "a.test", period: "7d" } } });
const seeds = [post("/_a/api/event", body), post("/_a/api/v1/overview", ov, auth), post("/_a/api/mcp", rpc, auth), post("/_a/api/v1/annotations", '{"date":"2026-12-01","text":"x"}', auth), `GET /_a/api/v1/annotations?from=2026-12-01&to=2026-12-05 HTTP/1.1\r\nHost: a.test\r\n${auth}\r\n`,
  `POST /_a/api/event HTTP/1.1\r\nHost: a.test\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`, `GET /_a/api/raw?from=2026-12-01&to=2026-12-02 HTTP/1.1\r\nHost: a.test\r\nRange: bytes=0-10\r\n${auth}\r\n`];
const junk = ["\0", "\r\n", "\n", "%", "%ff", "..", "/", "{", "}", "[", '"', "\\u", "\\ud800", "-1", "99999999999999999999", "1e999", "ffffffffffffffff", ":", "é", "\x80\xff", "Content-Length: 5\r\n", "Transfer-Encoding: chunked\r\n", "null", "[".repeat(5000), "a".repeat(40000)];
function mutate(x) {
  for (let k = rnd(4) + 1; k--; ) {
    const i = rnd(x.length), n = rnd(12);
    x = pick([() => x.slice(0, i) + pick(junk) + x.slice(i), () => x.slice(0, i) + x.slice(i + n), () => x.slice(0, i) + String.fromCharCode(rnd(256)) + x.slice(i + 1), () => x.slice(0, i), () => x + x.slice(i)])();
  }
  return Buffer.from(x, "latin1");
}
const bad = [];
const one = () => new Promise((done) => {
  const q = mutate(pick(seeds)), k = connect(8968, "127.0.0.1");
  let out = "";
  k.on("data", (d) => (out += d.toString("latin1"))), k.on("error", () => {});
  k.on("close", () => {
    const codes = [...out.matchAll(/^HTTP\/1\.1 (\d+)/gm)].map((m) => m[1]), c = codes[0] ?? "closed";
    seen[c] = (seen[c] ?? 0) + 1;
    if (codes.some((x) => x[0] === "5" && x !== "501")) bad.push([c, q.toString("latin1").slice(0, 400), out.slice(0, 300)]);
    done();
  });
  k.end(q);
});
let left = N;
await Promise.all(Array.from({ length: 24 }, async () => { while (left-- > 0) await one(); }));
const alive = await fetch(s.url + "/api/health").then((x) => x.ok, () => false);
console.log(JSON.stringify(seen), "panics in the log:", (s.out().match(/panick/g) ?? []).length, "alive:", alive);
for (const b of bad.slice(0, 5)) console.log(b);
const fail = bad.length || !alive || /panick/.test(s.out());
if (fail) console.log(s.out().slice(0, 1500));
await s.kill(), rmSync(s.dir, { recursive: true, force: true });
console.log(fail ? "failed" : "ok"), process.exit(fail ? 1 : 0);
