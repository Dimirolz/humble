// Minimal headless-Chrome driver over CDP (Node >= 22 has WebSocket). Chrome is always killed on exit.
// `person: true` makes it look like somebody's own Chrome: an automated one counts as an AI agent, not as a view.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
export const CHROME = process.env.CHROME || "google-chrome";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ width = 390, height = 844, person = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "humble-chrome-"));
  const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", ...(person ? ["--disable-blink-features=AutomationControlled"] : []), `--window-size=${width},${height}`, "about:blank"], { stdio: "ignore" });
  const kill = () => { try { chrome.kill("SIGKILL"); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  process.on("exit", kill);
  let port;
  for (let i = 0; i < 150 && !port; i++) { await sleep(100); const f = join(dir, "DevToolsActivePort"); if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0]; }
  if (!port) throw new Error("chrome did not start");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method) for (const l of listeners) l(d);
  };
  const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; pending.set(i, (d) => (d.error ? j(new Error(method + ": " + d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  const on = (f) => listeners.push(f);
  const evalJs = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("eval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const errors = [];
  on((d) => {
    if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push(d.params.args.map((a) => a.value ?? a.description).join(" "));
    if (d.method === "Log.entryAdded" && d.params.entry.level === "error") errors.push(d.params.entry.text + " " + (d.params.entry.url || ""));
  });
  await cdp("Page.enable"); await cdp("Runtime.enable"); await cdp("Log.enable"); await cdp("Network.enable");
  if (person) {
    const version = (await cdp("Browser.getVersion")).product.split("/")[1].split(".")[0];
    await cdp("Network.setUserAgentOverride", {
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`,
      userAgentMetadata: { brands: [{ brand: "Chromium", version }, { brand: "Google Chrome", version }], fullVersion: `${version}.0.0.0`, platform: "Linux", platformVersion: "", architecture: "x86", model: "", mobile: false },
    });
  }
  return { cdp, on, evalJs, errors, close: kill };
}

export async function phone(b, { dark = false } = {}) {
  await b.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await b.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await b.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
}

export async function goto(b, url) {
  const loaded = new Promise((r) => b.on((d) => d.method === "Page.loadEventFired" && r()));
  await b.cdp("Page.navigate", { url });
  await loaded;
}

/** waits until JS expression is truthy (polls every 20 ms) */
export async function until(b, expr, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await b.evalJs(expr)) return true; await sleep(20); }
  throw new Error("timeout waiting for " + expr);
}
