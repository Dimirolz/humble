// Builds the core for wasm32-unknown-unknown (examples/wasm.rs), runs a small site through it and prints its size and
// speed. The target's build must stay possible: nothing in the crate may need a host.
//   node core/app/test/wasm.mjs [events=20000] [days=30]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const core = `${import.meta.dirname}/../..`, [EVENTS = 20000, DAYS = 30] = process.argv.slice(2).map(Number);
execFileSync("cargo", ["build", "-q", "--release", "-p", "hbapp", "--example", "wasm", "--target", "wasm32-unknown-unknown"], { cwd: core, stdio: ["ignore", "inherit", "inherit"] });
const file = readFileSync(`${core}/target/wasm32-unknown-unknown/release/examples/wasm.wasm`), mod = await WebAssembly.compile(file);
const imports = WebAssembly.Module.imports(mod);
if (imports.length) throw new Error("the module wants something from a host: " + JSON.stringify(imports));
const x = (await WebAssembly.instantiate(mod)).exports, enc = new TextEncoder(), dec = new TextDecoder();
const call = (q) => {
  const b = enc.encode(JSON.stringify(q));
  const at = x.room(b.length); // may grow the memory
  new Uint8Array(x.memory.buffer).set(b, at);
  const n = x.request(), from = x.answer();
  return dec.decode(new Uint8Array(x.memory.buffer, from, n));
};
const DAY = 86_400_000_000, T = 1_794_564_420_000_000, ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ms = (f) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };
const mid = (a) => a.sort((p, q) => p - q)[a.length >> 1];
const compact = () => { for (let i = 0, r; (r = call({ tick: true, now: T })); i++) if (r.startsWith("error") || i > 5000) throw new Error("compaction: " + r); };

let bad = 0;
const ingest = ms(() => {
  for (let i = 0; i < EVENTS; i++) {
    const body = JSON.stringify({ d: "a.test", u: `https://a.test/post-${(i * 7919) % 60}`, r: i % 3 ? "" : "https://news.ycombinator.com/item", s: "desktop", t: `Post ${(i * 7919) % 60}` });
    bad += call({ method: "POST", path: "/api/event", body, ua, ip: `10.${(i * 31) % 200}.0.${i % 250}`, now: T - DAY * (DAYS - 1) + Math.floor((i / EVENTS) * (DAYS - 1) * DAY) }) !== '{"ok":true}';
    if (i % 2000 === 1999) compact();
  }
});
const rest = ms(compact);
const body = JSON.stringify({ site: "a.test", period: "30d", now: T }), ask = (o = {}) => call({ method: "POST", path: "/api/v1/overview", body, now: T, ...o });
const o = JSON.parse(ask());
if (bad || o.totals?.pageviews !== EVENTS) throw new Error(`${bad} hits refused, the dashboard counts ${o.totals?.pageviews} of ${EVENTS}`);
const cold = Array.from({ length: 15 }, () => ms(() => ask({ cold: true }))), warm = Array.from({ length: 30 }, () => ms(ask));
console.log(`the core as Wasm: ${(file.length / 1024).toFixed(0)} KB, gzip ${(gzipSync(file, { level: 9 }).length / 1024).toFixed(0)} KB (hbcore alone: ${(readFileSync(`${core}/hbcore.wasm`).length / 1024).toFixed(0)} KB)`);
console.log(`${EVENTS} events over ${DAYS} days: ${(ingest / EVENTS * 1000).toFixed(0)} µs per page view with its compaction, last steps ${rest.toFixed(0)} ms; the dashboard ${mid(cold).toFixed(1)} ms with an empty memory, ${mid(warm).toFixed(1)} ms after that; ${(x.memory.buffer.byteLength / 1048576).toFixed(0)} MB of memory`);
