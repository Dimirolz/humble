// The storage formats hold: data/format1/ was written by the first build of this program, data/format2/ by 0.8.0, the first
// one whose finished days forget their visitors' ids; half of its days had already done so. Every later build must give the
// same answers from both, as they are, after a compaction and after a restart.
//   node targets/vps/test/format.mjs
//   HUMBLE_BIN=… node targets/vps/test/format.mjs --make     writes the last one anew: only together with a new format number
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "./server.mjs";

const FORMATS = ["format1", "format2"], make = process.argv.includes("--make");
const D = 86_400_000_000, T = Date.UTC(2026, 9, 20, 12) * 1000, NOW = T + 20 * D, H = { authorization: "Bearer test-token", "content-type": "application/json" };
let s, bad = 0;
const ask = (p, body, now = NOW) => fetch(s.url + p + (p.includes("?") ? "&" : "?") + `site=a.test&now=${now}`, { method: body ? "POST" : "GET", headers: H, body: body && JSON.stringify(body) }).then((r) => r.text());
const days = [...Array(21).keys()].map((i) => new Date((T + i * D) / 1000).toISOString().slice(0, 10));
const day = (r) => ({ from: r[0], to: r.at(-1) });
const tool = (name, args) => ask("/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { site: "a.test", ...args } } });
async function answers(late) {
  // `late`: when the fixture was made; the dropped bots carry the real time
  const out = { late, dropped: await ask("/api/v1/overview", { site: "a.test", period: "7d" }, late) };
  for (const [k, p, b] of [
    ["overview", "/api/v1/overview", { site: "a.test", ...day(days) }],
    ["one page", "/api/v1/overview", { site: "a.test", ...day(days), filters: [{ dim: "path", value: "/p1" }] }],
    ["sources", "/api/v1/list", { site: "a.test", ...day(days), dim: "channel" }],
    ["notes", "/api/v1/annotations"], ["tokens", "/api/tokens"],
    ...[0, 5, 12, 20].map((i) => [`export ${days[i]}`, `/api/v1/export?day=${days[i]}`]),
  ]) out[k] = await ask(p, b);
  out.agents = await tool("agents", { period: "30d" }), out["one agent"] = await tool("agents", { period: "30d", agent: "chatgpt-user" }), out["all time"] = await tool("overview", { period: "all" });
  return out;
}
const compact = (steps) => ask(`/api/compact?force=1&steps=${steps}`, {});
const same = (t) => String(t).replace(/"etag":"[^"]*",?/g, "").replace(/"last_used":("[^"]*"|\d+|null)/g, "");

async function write(dir) {
  s = await start(8981, { dir });
  const ua = ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Mozilla/5.0 (compatible; ChatGPT-User/1.0)", "curl/8.5"];
  const send = (from, to) => ask("/api/test/bulk", [...Array(to - from).keys()].map((k) => k + from).map((i) => ({ ts: T + Math.floor((i * 20 * D) / 400), ip: `192.0.2.${i % 97}`, country: ["DE", "GE", "US"][i % 3], city: "", ua: ua[i % 9 < 7 ? i % 2 : i % 9 === 7 ? 2 : 3], body: JSON.stringify({ d: "a.test", u: `https://a.test/p${i % 5}`, r: i % 4 ? "" : "https://news.ycombinator.com/", s: "desktop", t: `Page ${i % 5}` }) })));
  console.log(await send(0, 200)), await compact(500), await ask("/api/test/salts", {}), await compact(500); // the first ten days forget
  await send(200, 320), await compact(1); // the second part is not merged yet
  await ask("/api/v1/annotations", { date: days[5], text: "a note" }), await ask("/api/tokens", { name: "an agent", scope: "read" });
  await send(320, 400); // these stay in the log, the last bots too
  const bots = async (n) => { for (let i = 0; i < n; i++) await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": i % 3 ? "curl/8.5" : "Googlebot/2.1" }, body: JSON.stringify({ d: "a.test", u: "https://a.test/", s: "desktop" }) }); await new Promise((r) => setTimeout(r, 1500)); };
  await bots(12), await compact(1), await bots(7), await send(390, 400);
  await s.kill("SIGTERM");
}
async function one(name) {
  const at = join(dirname(fileURLToPath(import.meta.url)), "data", name), dir = make ? join(at, "data") : mkdtempSync(join(tmpdir(), "humble-format-"));
  if (make) rmSync(at, { recursive: true, force: true }), await write(dir);
  else cpSync(join(at, "data"), dir, { recursive: true });
  s = await start(8981, { dir });
  const want = make ? {} : JSON.parse(readFileSync(join(at, "answers.json"), "utf8"));
  const now = await answers(want.late ?? Date.now() * 1000);
  if (make) {
    await s.kill();
    writeFileSync(join(at, "answers.json"), JSON.stringify(now, null, 1) + "\n");
    console.log(Object.entries(now).map(([k, v]) => `${k}: ${same(v).slice(0, 160)}`).join("\n"));
    return;
  }
  const check = (when, got) => { for (const k in want) if (same(got[k]) !== same(want[k])) bad++, console.log(`FAIL ${name} ${when}, ${k}:\n  want ${same(want[k]).slice(0, 400)}\n  got  ${same(got[k]).slice(0, 400)}`); };
  check("as it is", now);
  await compact(500);
  check("after a compaction", await answers(want.late));
  await s.kill("SIGTERM"), (s = await start(8981, { dir }));
  check("after a restart", await answers(want.late));
  // without their salts the finished days forget the visitors' ids: the same answers but for these
  await ask("/api/test/salts", {}), await compact(500);
  const forgot = JSON.parse(await ask("/api/test/stats")).forgot;
  if (forgot < 15) bad++, console.log(`FAIL ${name}: only ${forgot} days forgot their visitors' ids`);
  const plain = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => { const seen = []; return [k, k.startsWith("export") ? v.replace(/"visitor":"(\w+)"/g, (_, id) => `"visitor":${seen.includes(id) ? seen.indexOf(id) : seen.push(id) - 1}`) : v]; }));
  Object.assign(want, plain(want));
  check("without the ids", plain(await answers(want.late)));
  await s.kill(), rmSync(dir, { recursive: true });
  console.log(`${name}: ${4 * (Object.keys(want).length - 1)} answers compared, ${bad} differences so far`);
}
for (const name of make ? FORMATS.slice(-1) : FORMATS) await one(name);
if (!make) console.log(bad ? "FAIL" : "ok: the same answers from every format");
process.exit(bad ? 1 : 0);
