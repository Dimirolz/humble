// Odd requests and the answers every target gives to them: what two programs with the same rules easily do differently
// (names like "constructor", strange spaces, lengths, keys, links). test/data/odd.jsonl, one request a line, in order:
//   name; send: "METHOD /path"; key: false for none (else the owner's); headers (a view has VIEW's and an address of its
//   own); body (JSON) or raw (its text), where {{x*N}} is x N times; status; has: what the answer contains (objects may
//   have more fields, lists may not)
//   node test/odd-test.mjs <base URL of an empty install in test mode, not public, with a.test and b.test> [--show]
import { readFileSync } from "node:fs";

const [base, show] = process.argv.slice(2);
const cases = readFileSync(new URL("data/odd.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const VIEW = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", "x-test-country": "DE", "x-test-time": String(Date.UTC(2026, 10, 13, 9, 7) * 1000) };
const has = (x, want) => (Array.isArray(want) ? Array.isArray(x) && x.length === want.length && want.every((w, i) => has(x[i], w))
  : want && typeof want === "object" ? !!x && typeof x === "object" && Object.keys(want).every((k) => Object.hasOwn(x, k) && has(x[k], want[k])) : x === want);
let bad = 0;
for (const [i, c] of cases.entries()) {
  const [method, path] = c.send.split(" "), text = c.raw ?? (c.body === undefined ? undefined : JSON.stringify(c.body));
  // a header's text goes out as UTF-8
  const headers = Object.fromEntries(Object.entries({ ...(c.key === false ? {} : { authorization: "Bearer test-token" }), ...(path === "/api/event" ? { ...VIEW, "x-test-ip": `10.0.${i >> 8}.${i & 255}` } : {}), ...c.headers }).map(([k, v]) => [k, Buffer.from(v).toString("latin1")]));
  const r = await fetch(base + path, { method, headers, body: text?.replace(/\{\{(.)\*(\d+)\}\}/gu, (_, x, n) => x.repeat(+n)) });
  let x = await r.text();
  try { x = JSON.parse(x); } catch {}
  const ok = r.status === c.status && (c.has === undefined || has(x, c.has));
  if (!ok) bad++;
  if (!ok || show) console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: ${r.status} ${JSON.stringify(x).slice(0, 400)}${ok ? "" : `\n     expected ${c.status} ${JSON.stringify(c.has)}`}`);
}
console.log(bad ? `FAIL: ${bad} of ${cases.length} answers` : `ok: ${cases.length} odd requests answered as agreed`);
process.exit(bad ? 1 : 0);
