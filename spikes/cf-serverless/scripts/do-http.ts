// Real HTTP ingest for the Worker differential in DO mode: every event is one POST /api/event with the
// X-Test-* facts (test mode), C concurrent clients, in arrival order; after each generated UTC day the
// owner compaction (POST /api/compact, all configured sites) runs until nothing is left, like the cron
// would over a day. The last --tail events are sent after a forced drain with the sites' alarms paused,
// so they stay in the DO WAL (the log tail path of every reader).
//   node scripts/do-http.ts URL EVENTS.jsonl [--tail 2500] [--c 32] [--sites a,b] [--agents K]
// --agents K (v0.6): after every K-th event, an AI agent's hit on the same site, page and time (webdriver flag,
// Headless Chrome, a ChatGPT signature, Claude Desktop, a rewritten UA in turn). The Go oracle never sees them, so the
// differential stays at 0 only if no agent hit reaches the human numbers; each must be answered class "agent".
import { readFileSync } from "node:fs";

const [url, evf, ...rest] = process.argv.slice(2);
const arg = (k: string, d: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const tailN = +arg("--tail", "0");
const C = +arg("--c", "32");
const sites = arg("--sites", "site-a,site-b,site-c,site-d").split(",");
const H = { authorization: "Bearer test-token" };
const agentsK = +arg("--agents", "0");
const CH = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const AGENTS: { ua: string; w?: number; sig?: string; want: string }[] = [
  { ua: CH, w: 1, want: "webdriver" },
  { ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0.0.0 Safari/537.36", w: 1, want: "headlesschrome" },
  { ua: CH, sig: '"https://chatgpt.com"', want: "chatgpt" },
  { ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/1.2.3 Chrome/142.0.0.0 Electron/38.0.0 Safari/537.36", want: "claude-desktop" },
  { ua: CH, w: 2, want: "ua-rewritten" },
];
let lines = readFileSync(evf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
let agentsSent = 0, agentsOk = 0;
if (agentsK > 0) {
  const out: any[] = [];
  lines.forEach((e, i) => {
    out.push(e);
    if (i % agentsK !== agentsK - 1) return;
    let b: any;
    try { b = JSON.parse(e.body); } catch { return; }
    if (!b.s) return; // the generator's no-JS hits stay bots
    const a = AGENTS[out.length % AGENTS.length];
    out.push({ ...e, ua: a.ua, sig: a.sig, want: a.want, ip: "2001:db8:a::" + (i % 4096).toString(16), body: JSON.stringify({ ...b, ...(a.w ? { w: a.w } : {}) }) });
  });
  lines = out;
}
let fails = 0, sent = 0;
async function send(items: any[]) {
  let i = 0;
  await Promise.all(Array.from({ length: C }, async () => {
    while (i < items.length) {
      const e = items[i++];
      const r = await fetch(url + "/api/event", { method: "POST", body: e.body, headers: { "user-agent": e.ua, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country, "x-test-city": e.city, ...(e.sig ? { "signature-agent": e.sig } : {}) } });
      const j = (await r.json()) as any;
      if (e.want) {
        agentsSent++;
        if (j.ok && j.class === "agent" && j.agent === e.want) agentsOk++;
        else if (fails++ < 5) console.error("agent hit not counted as", e.want, j);
        continue;
      }
      if (j.class === "agent") { fails++; console.error("a generated (human) hit was classified as an agent", e.ua, j); }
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
console.log(JSON.stringify({ sent, fails, tail: tailN, ...(agentsK ? { agents_sent: agentsSent, agents_ok: agentsOk } : {}), owner_steps: steps, seconds: (Date.now() - t0) / 1000 }));
