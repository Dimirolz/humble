// A really full disk: fills a small tmpfs while events come in, frees space, checks that what was confirmed is there.
//   sudo mount -t tmpfs -o size=4m,uid=$(id -u) tmpfs /tmp/small && node targets/vps/test/full-disk.mjs /tmp/small
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { start } from "./server.mjs";
const dir = join(process.argv[2], "data"), ballast = join(process.argv[2], "ballast");
const { mkdirSync } = await import("node:fs");
mkdirSync(dir, { mode: 0o700 });
let s = await start(8921, { dir });
const NOW = Date.now() * 1000, ok = new Set(), no = new Set(), H = { authorization: "Bearer test-token" };
let n = 0;
const send = async (k) => { for (let i = 0; i < k; i++) await Promise.all(Array.from({ length: 20 }, async () => { const id = ++n; const r = await (await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", "x-test-time": String(NOW - 9e8 + id) }, body: JSON.stringify({ d: "a.test", u: `https://a.test/${id}?${"x".repeat(100)}`, s: "desktop" }) })).json(); (r.ok ? ok : no).add(id); })); };
const compact = async () => (await fetch(s.url + "/api/compact?force=1&steps=50", { method: "POST", headers: H })).status;
const check = async (w) => {
  const seen = new Map(), day = (t) => new Date(t / 1000 + 4 * 36e5).toISOString().slice(0, 10);
  for (const d of new Set([day(NOW - 9e8), day(NOW)])) for (const l of (await (await fetch(`${s.url}/api/v1/export?site=a.test&day=${d}`, { headers: H })).text()).split("\n").filter(Boolean)) { const k = +JSON.parse(l).path.slice(1).split("?")[0]; seen.set(k, (seen.get(k) ?? 0) + 1); }
  const bad = [...ok].filter((i) => seen.get(i) !== 1).length + [...no].filter((i) => seen.has(i)).length;
  console.log(`${w}: ${ok.size} confirmed, ${no.size} refused, ${seen.size} stored, ${bad} wrong`);
  if (bad) process.exitCode = 1;
};
await send(20);
try { writeFileSync(ballast, Buffer.alloc(64 << 20)); } catch (e) { console.log("ballast:", e.code); }
await send(20), console.log("compaction on a full disk:", await compact()), await check("full");
await s.kill(), s = await start(8921, { dir, mayFail: true });
console.log("restart on a full disk:", s.up ? "runs" : s.out().trim());
if (s.up) await check("full, restarted");
await s.kill(), rmSync(ballast), s = await start(8921, { dir });
await send(20), console.log("compaction with space:", await compact()), await check("space again");
await s.kill(), s = await start(8921, { dir }), await check("restarted"), await s.kill();
