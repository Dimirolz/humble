// Real HTTP ingest for the Worker differential in DO mode: every event is one POST /api/event with the
// X-Test-* facts (test mode), C concurrent clients, in arrival order; after each generated UTC day the
// owner compaction (POST /api/compact, all configured sites) runs until nothing is left, like the cron
// would over a day. The last --tail events are sent after a forced drain with the sites' alarms paused,
// so they stay in the DO WAL (the log tail path of every reader).
//   node scripts/do-http.ts URL EVENTS.jsonl [--tail 2500] [--c 32] [--sites a,b]
import { readFileSync } from "node:fs";

const [url, evf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const tailN = +arg("--tail", "0");
const C = +arg("--c", "32");
const sites = arg("--sites", "site-a,site-b,site-c,site-d").split(",");
const H = { authorization: "Bearer test-token" };
const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
let fails = 0, sent = 0;
async function send(items: any[]) {
  let i = 0;
  await Promise.all(Array.from({ length: C }, async () => {
    while (i < items.length) {
      const e = items[i++];
      const r = await fetch(url + "/api/event", { method: "POST", body: e.body, headers: { "user-agent": e.ua, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country, "x-test-city": e.city } });
      const j = (await r.json()) as any;
      sent++;
      if (!j.ok && j.reason !== "Bot" && j.reason !== "NoJs") {
        fails++;
        if (fails < 5) console.error("event failed", j);
      }
    }
  }));
}
async function compact(force = false) {
  for (let i = 0; i < 100_000; i++) {
    const r = await fetch(url + `/api/compact${force ? "?force=1" : ""}`, { method: "POST", headers: H });
    const j = (await r.json()) as any;
    if (!r.ok) throw new Error("compact " + JSON.stringify(j));
    if (!j.more) return i;
  }
}
const t0 = Date.now();
const cut = lines.length - tailN;
const DAY = 86_400_000_000;
let steps = 0;
for (let i = 0; i < cut; ) {
  const d = Math.floor(lines[i].ts / DAY);
  let j = i;
  while (j < cut && Math.floor(lines[j].ts / DAY) === d) j++;
  await send(lines.slice(i, j));
  steps += (await compact()) ?? 0;
  i = j;
}
steps += (await compact(true)) ?? 0;
for (const s of sites) await fetch(url + `/api/test/pause?site=${s}&on=1`, { method: "POST", headers: H });
await send(lines.slice(cut));
await new Promise((r) => setTimeout(r, 1500));
console.log(JSON.stringify({ sent, fails, tail: tailN, owner_steps: steps, seconds: (Date.now() - t0) / 1000 }));
