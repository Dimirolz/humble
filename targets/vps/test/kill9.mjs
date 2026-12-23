// kill -9 under load, eight times over the same data: every confirmed view is there once, and a visitor from before the
// restart is the same visitor after it.
//   node targets/vps/test/kill9.mjs [port]
import { rmSync } from "node:fs";
import { start } from "./server.mjs";
const port = +(process.argv[2] ?? 8931), NOW = Date.now() * 1000, T = NOW - 60e6, H = { authorization: "Bearer test-token" };
const ok = new Set(), asked = new Set();
let n = 0, dir, s;
for (let round = 0; round < 8; round++) {
  s = await start(port, { dir }), dir = s.dir;
  let live = true;
  const load = Promise.all(Array.from({ length: 32 }, async () => {
    while (live) {
      const id = ++n;
      asked.add(id);
      try {
        const r = await (await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", "x-test-time": String(T + id), "x-test-ip": `10.0.${id % 50}.1` }, body: JSON.stringify({ d: "a.test", u: `https://a.test/${id}`, s: "desktop" }) })).json();
        if (r.ok) ok.add(id);
      } catch { live = false; }
    }
  }));
  const comp = (async () => { while (live) await fetch(s.url + "/api/compact?force=1", { method: "POST", headers: H }).catch(() => {}); })();
  await new Promise((r) => setTimeout(r, 1200 + Math.random() * 800));
  await s.kill("SIGKILL"), live = false, await load, await comp;
}
s = await start(port, { dir });
const seen = new Map(), days = new Set([T, NOW].map((t) => new Date(t / 1000 + 4 * 36e5).toISOString().slice(0, 10)));
for (const d of days) for (const l of (await (await fetch(`${s.url}/api/v1/export?site=a.test&day=${d}`, { headers: H })).text()).split("\n").filter(Boolean)) { const k = +JSON.parse(l).path.slice(1); seen.set(k, (seen.get(k) ?? 0) + 1); }
const o = await (await fetch(s.url + "/api/v1/overview", { method: "POST", headers: H, body: JSON.stringify({ site: "a.test", period: "7d" }) })).json();
await s.kill(), rmSync(dir, { recursive: true, force: true });
const lost = [...ok].filter((i) => !seen.has(i)).length, twice = [...seen.values()].filter((c) => c > 1).length, extra = [...seen.keys()].filter((i) => !ok.has(i)).length;
console.log(`8 kills: ${ok.size} confirmed, ${seen.size} stored, ${lost} lost, ${twice} twice, ${extra} stored without an answer (at most ${8 * 32}); the dashboard: ${o.totals.pageviews} views, ${o.totals.visitors} visitors (50 people)`);
process.exit(lost || twice || extra > 256 || o.totals.pageviews !== seen.size || (o.totals.visitors !== 50 && Math.floor(T / 864e8) === Math.floor(NOW / 864e8)) ? 1 : 0);
