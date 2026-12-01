// The browser half of the onboarding proof: one headless Chrome, phone-sized.
//   node cli/proof/browser.mjs CHROME OWNER_LINK BLOG_URL OUTDIR
// Tab A opens the owner's dashboard (empty: the first-run screen) and is shot in light and dark; then tab B opens
// the blog once (the first view) while tab A is filmed every 200 ms until the overview shows the view.
// Prints {visit_at, flip_ms, data_ms, frames} as JSON.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [bin, owner, blog, out] = process.argv.slice(2);
mkdirSync(join(out, "frames"), { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "cdp-"));
const chrome = spawn(bin, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--window-size=390,844", "--disable-blink-features=AutomationControlled", "about:blank"], { stdio: "ignore" });
const kill = () => { try { chrome.kill("SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); };
process.on("exit", kill);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let port;
for (let i = 0; i < 100 && !port; i++) { await sleep(100); const f = join(dir, "DevToolsActivePort"); if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0]; }
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; pending.set(i, (d) => (d.error ? j(new Error(method + ": " + d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (js) => (await cdp("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true })).result.value;
  const shot = async (file) => writeFileSync(file, Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).data, "base64"));
  return { ws, cdp, evalJs, shot };
}
const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const A = await connect(pages.find((t) => t.type === "page").webSocketDebuggerUrl);
await A.cdp("Page.enable");
await A.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await A.cdp("Page.navigate", { url: owner });
for (let i = 0; i < 50 && !(await A.evalJs("!!document.querySelector('.firstrun')")); i++) await sleep(200);
await sleep(400);
await A.shot(join(out, "firstrun-light.png"));
await A.evalJs("document.querySelector('[data-theme=dark]').click()");
await sleep(300);
await A.shot(join(out, "firstrun-dark.png"));
await A.evalJs("document.querySelector('[data-theme=light]').click()");
await sleep(300);
// tab B: the reader
const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
const B = await connect(t.webSocketDebuggerUrl);
await B.cdp("Page.enable");
// headless Chrome says "HeadlessChrome" in its UA and sets navigator.webdriver, which make it an AI agent (v0.6), not a
// view: the reader is a normal desktop Chrome (webdriver hidden by the flag above; the UA and userAgentData's brands
// name the binary's own version, as in a person's Chrome)
const ver = (await B.cdp("Browser.getVersion")).product.split("/")[1].split(".")[0];
await B.cdp("Network.setUserAgentOverride", { userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver}.0.0.0 Safari/537.36`,
  userAgentMetadata: { brands: [{ brand: "Chromium", version: ver }, { brand: "Google Chrome", version: ver }], fullVersion: `${ver}.0.0.0`, platform: "Linux", platformVersion: "", architecture: "x86", model: "", mobile: false } });
const visitAt = Date.now();
await B.cdp("Page.navigate", { url: blog });
let flip = null, data = null, n = 0;
// tab A is in the background now; bring it to front so its timers run at full speed (a real owner looks at it)
await fetch(`http://127.0.0.1:${port}/json/activate/${pages.find((x) => x.type === "page").id}`);
while (Date.now() - visitAt < 60_000) {
  await A.shot(join(out, "frames", `f${String(n++).padStart(4, "0")}.png`));
  const s = await A.evalJs("({ f: !!document.querySelector('.firstrun .wait b'), fr: !!document.querySelector('.firstrun'), v: document.querySelector('.tile .v')?.textContent })");
  if (s.f && flip === null) flip = Date.now() - visitAt;
  if (flip !== null && !s.fr && s.v && s.v !== "0") { data = Date.now() - visitAt; break; }
  await sleep(200);
}
for (let i = 0; i < 5; i++) { await A.shot(join(out, "frames", `f${String(n++).padStart(4, "0")}.png`)); await sleep(200); }
await A.shot(join(out, "after-first-view.png"));
console.log(JSON.stringify({ visit_at: visitAt, flip_ms: flip, data_ms: data, frames: n }));
A.ws.close(); B.ws.close();
kill();
process.exit(0);
