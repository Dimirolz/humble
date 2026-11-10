// POSTs events (JSONL as in scripts/do-http.ts) one by one with X-Test-* facts: late events for a test-mode Worker
//   node scripts/post-events.mjs URL EVENTS.jsonl
import { readFileSync } from "node:fs";
const [url, f] = process.argv.slice(2);
let ok = 0, bad = 0;
for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
  const e = JSON.parse(l);
  const r = await fetch(url + "/api/event", { method: "POST", body: e.body, headers: { "user-agent": e.ua, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country, "x-test-city": e.city } });
  (r.status < 300 ? ok++ : bad++); await r.text();
}
console.log(JSON.stringify({ ok, bad }));
