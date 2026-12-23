// Minimal CDP driver for the phone part of the local proof (agent-browser resets device emulation on
// every `open`). Launches one headless Chrome, emulates an iPhone (390x844, mobile, touch, iOS UA), runs
// the steps, optionally screenshots, and always kills Chrome.
//   node scripts/cdp-phone.mjs CHROME_BIN '<steps json>' [screenshot.png]
//   CDP_ARGS="--disable-blink-features=AutomationControlled": navigator.webdriver false, so the tracker counts the visit
// steps: [["goto", url], ["click", css], ["wait", ms], ["eval", js]]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [bin, stepsJson, shot] = process.argv.slice(2);
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const dir = mkdtempSync(join(tmpdir(), "cdp-"));
const chrome = spawn(bin, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run",
  "--host-resolver-rules=MAP *.test 127.0.0.1", "--window-size=390,844", ...(process.env.CDP_ARGS ?? "").split(" ").filter(Boolean), "about:blank"], { stdio: "ignore" });
const kill = () => { try { chrome.kill("SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); };
process.on("exit", kill);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    const f = join(dir, "DevToolsActivePort");
    if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0];
  }
  if (!port) throw new Error("chrome did not start");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method) events.push(d);
  };
  const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; pending.set(i, (d) => (d.error ? j(new Error(method + ": " + d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  await cdp("Page.enable");
  await cdp("Network.setUserAgentOverride", { userAgent: UA, platform: "iPhone" });
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  const evalJs = async (js) => (await cdp("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true })).result.value;
  for (const [op, arg] of JSON.parse(stepsJson)) {
    if (op === "goto") { await cdp("Page.navigate", { url: arg }); await sleep(1500); }
    else if (op === "click") { await evalJs(`document.querySelector(${JSON.stringify(arg)}).click()`); await sleep(1500); }
    else if (op === "wait") await sleep(arg);
    else if (op === "eval") console.log(JSON.stringify(await evalJs(arg)));
  }
  if (shot) {
    const h = await evalJs("document.documentElement.scrollHeight");
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: Math.min(h, 4000), deviceScaleFactor: 2, mobile: true });
    await sleep(500);
    const { data } = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(shot, Buffer.from(data, "base64"));
    console.log(JSON.stringify({ screenshot: shot, height: h }));
  }
  ws.close();
} finally {
  kill();
}
