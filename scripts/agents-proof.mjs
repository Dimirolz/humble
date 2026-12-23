// Where real visits land (v0.6): one page with the tracker (served on 127.0.0.1, a secure context like
// https, data-allow-local), visited by real Chrome processes and by curl; after each visit the Worker's overview says
// whether it became a human page view, an AI agent (and which) or a dropped bot (and why).
//   node scripts/agents-proof.mjs http://127.0.0.1:PORT/_a TOKEN SITE [CHROME]     (a test-mode worker with SITE)
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [api, token, site] = process.argv.slice(2, 5);
const bin = process.argv[5] ?? join(homedir(), ".agent-browser/browsers", readdirSync(join(homedir(), ".agent-browser/browsers")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop(), "chrome");
const ver = /(\d+)\.\d+\.\d+\.\d+/.exec(execFileSync(bin, ["--version"], { encoding: "utf8" }))[1];
const tracker = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../tracker/script.js"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page = 0;
const srv = createServer((req, res) => {
  if (req.url === "/script.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(tracker);
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Proof ${req.url}</title><p>proof
<script defer src="/script.js" data-site="${site}" data-allow-local data-api="${api}/api/event"></script>`);
}).listen(8998, "127.0.0.1");

async function state() {
  const r = await fetch(api + "/api/v1/overview", { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ site, period: "today" }) });
  const j = await r.json();
  return { pv: j.totals.pageviews, agents: Object.fromEntries((j.agents?.top ?? []).map((x) => [x.key, x.hits])), drops: j.dropped.today };
}
function diff(a, b) {
  const out = [];
  if (b.pv !== a.pv) out.push(`human +${b.pv - a.pv}`);
  for (const k of Object.keys(b.agents)) if (b.agents[k] !== (a.agents[k] ?? 0)) out.push(`agent ${k} +${b.agents[k] - (a.agents[k] ?? 0)}`);
  for (const k of Object.keys(b.drops)) if (k !== "total" && !/^(ua|nojs|asn)$/.test(k) && b.drops[k] !== (a.drops[k] ?? 0)) out.push(`bot ${k} +${b.drops[k] - (a.drops[k] ?? 0)}`);
  for (const k of ["ua", "nojs", "asn"]) if ((b.drops[k] ?? 0) !== (a.drops[k] ?? 0) && !out.some((x) => x.startsWith(`bot ${k}/`))) out.push(`bot ${k} +${b.drops[k] - (a.drops[k] ?? 0)}`);
  return out.join(", ") || "nothing";
}

/** one Chrome process, one page; cdp = through DevTools (navigate), or a plain launch with the URL (no DevTools) */
async function chrome(args, { cdp = true, override = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "proof-"));
  const url = `http://127.0.0.1:8998/p${++page}`;
  const c = spawn(bin, ["--headless=new", "--no-sandbox", `--user-data-dir=${dir}`, "--no-first-run", ...(cdp ? ["--remote-debugging-port=0"] : []), ...args, cdp ? "about:blank" : url], { stdio: "ignore" });
  let seen = null;
  try {
    if (cdp) {
      let port;
      for (let i = 0; i < 100 && !port; i++) { await sleep(100); const f = join(dir, "DevToolsActivePort"); if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0]; }
      const t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === "page");
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      let id = 0; const pend = new Map();
      ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
      const call = (method, params = {}) => new Promise((r, j) => { const i = ++id; pend.set(i, (d) => (d.error ? j(new Error(d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
      if (override) await call("Network.setUserAgentOverride", override);
      await call("Page.navigate", { url });
      await sleep(1500);
      seen = (await call("Runtime.evaluate", { expression: "({ webdriver: navigator.webdriver, ua: navigator.userAgent.replace(/^Mozilla\\/5.0 \\([^)]*\\) /, ''), brands: navigator.userAgentData ? navigator.userAgentData.brands.map(b => b.brand + ' ' + b.version).filter(b => !/Not/.test(b)).join(', ') || '(empty)' : '(none)' })", returnByValue: true })).result.value;
      ws.close();
    } else await sleep(4000);
  } finally {
    c.kill("SIGKILL");
    await sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
  return seen;
}
// a dropped hit's counter rides the isolate's next accepted hit to the DO: one known human hit after it carries it
// (the table subtracts it: "carrier")
async function curl(ua, body) {
  const r = execFileSync("curl", ["-s", "-X", "POST", api + "/api/event", "-H", "user-agent: " + ua, "--data", JSON.stringify(body)], { encoding: "utf8" });
  execFileSync("curl", ["-s", "-X", "POST", api + "/api/event", "-H", "user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0", "--data", JSON.stringify({ d: site, u: "http://127.0.0.1:8998/carrier", s: "desktop" })]);
  return { carrier: 1, answer: r };
}

const HUMAN = "--disable-blink-features=AutomationControlled";
const UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver}.0.0.0 Safari/537.36`;
const meta = { brands: [{ brand: "Chromium", version: ver }, { brand: "Google Chrome", version: ver }], fullVersion: `${ver}.0.0.0`, platform: "Linux", platformVersion: "", architecture: "x86", model: "", mobile: false };
const CASES = [
  ["headless Chrome as it comes (CDP)", () => chrome([])],
  ["headless Chrome, launched with the URL (no DevTools)", () => chrome([], { cdp: false })],
  ["headless Chrome, webdriver hidden (AutomationControlled off)", () => chrome([HUMAN])],
  ["webdriver hidden + --user-agent Chrome/142 (an old UA)", () => chrome([HUMAN, "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"])],
  ["webdriver hidden + CDP UA override without metadata", () => chrome([HUMAN], { override: { userAgent: UA } })],
  ["agentic browser UA: Claude desktop (webdriver hidden)", () => chrome([HUMAN, `--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/1.4.2 Chrome/${ver}.0.0.0 Electron/38.2.0 Safari/537.36`])],
  ["agentic browser UA: ChatGPT Agent token (webdriver hidden)", () => chrome([HUMAN, `--user-agent=${UA} ChatGPT Agent/1.0`])],
  ["Playwright-style: webdriver set, UA rewritten to a normal Chrome", () => chrome([`--user-agent=${UA}`])],
  ["normal Chrome (webdriver hidden, UA and brands of the binary's own version)", () => chrome([HUMAN], { override: { userAgent: UA, userAgentMetadata: meta } })],
  ["curl/8.5.0 with the tracker's body", () => curl("curl/8.5.0", { d: site, u: "http://127.0.0.1:8998/curl", s: "desktop" })],
  ["curl with a Chrome UA, no screen class", () => curl(UA, { d: site, u: "http://127.0.0.1:8998/curl2" })],
  ["ChatGPT-User fetch (no JS)", () => curl("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", { d: site, u: "http://127.0.0.1:8998/x" })],
  ["GPTBot crawl", () => curl("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot", { d: site, u: "http://127.0.0.1:8998/x", s: "desktop" })],
];
const rows = [];
for (const [label, run] of CASES) {
  const a = await state();
  const seen = await run();
  await sleep(1200);
  const b = await state();
  if (seen?.carrier) b.pv -= 1;
  rows.push({ case: label, browser: seen && !seen.carrier ? seen : undefined, answer: seen?.answer, landed: diff(a, b) });
  console.error(label, "->", rows.at(-1).landed);
}
srv.close();
console.log(JSON.stringify({ chrome: ver, rows }, null, 1));
process.exit(0);
