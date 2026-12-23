// Browser differential: the dashboard's own query path (normalized cache + Wasm core) in headless Chrome
// over the local Worker, in three passes per query file: cold (empty cache), reload (chunks from
// IndexedDB) and again in the same page (decoded chunks and results from memory). One Chrome, killed at
// the end. Writes OUT.cold.json, OUT.idb.json, OUT.mem.json, OUT.results.json (compare each with cforacle compare).
//   node scripts/browser-diff.mjs CHROME_BIN BASE_URL QUERIES.json OUT [--no-rollups] [--no-batch] [--token test-token] [--page browser.html]
// --page: the dashboard page (default: thin.html, the thin dashboard: the server computes, results cached by
// etag, so "idb" = rows from IndexedDB after the server said "same"; browser.html: the browser-compute
// build of scripts/build-dashboard.mjs --with-browser)
// --no-batch: the v0.3 read path (a GET per range, filtered days scanned in the browser); default: POST
// /api/read batches and filter-set blocks from POST /api/fx
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [bin, base, qf, out, ...rest] = process.argv.slice(2);
const useRollups = !rest.includes("--no-rollups");
const batchOn = !rest.includes("--no-batch");
const pageName = rest.includes("--page") ? rest[rest.indexOf("--page") + 1] : "thin.html"; // index.html is the Solid dashboard (v0.4); scripts/v1-browser.mjs drives it
const token = rest.includes("--token") ? rest[rest.indexOf("--token") + 1] : "test-token";
const qs = JSON.parse(readFileSync(qf, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "bdiff-"));
const chrome = spawn(bin, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
try {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    const f = join(dir, "DevToolsActivePort");
    if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0];
  }
  let page;
  for (let i = 0; i < 50 && !page; i++) { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); if (!page) await sleep(100); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; pending.set(i, (d) => (d.error ? j(new Error(method + ": " + d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (js) => {
    const r = await cdp("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  };
  await cdp("Page.enable");
  let nav = 0;
  const open = async () => {
    await cdp("Page.navigate", { url: "about:blank" });
    await sleep(200);
    await cdp("Page.navigate", { url: `${base}/${pageName}?n=${++nav}#token=${token}` });
    for (let i = 0; i < 300; i++) { await sleep(100); if (await evalJs("!!window.humbleTest").catch(() => false)) return; }
    throw new Error("dashboard did not load");
  };
  const pass = async (name, cold, results) => {
    const res = [];
    const meter = {};
    const t0 = Date.now();
    for (let i = 0; i < qs.length; i += 16) {
      const batch = qs.slice(i, i + 16);
      // one query per call keeps errors per query; a batch shares one sync
      const r = await evalJs(`(async () => { const qs = ${JSON.stringify(batch)}; const out = [];
        for (const [j, q] of qs.entries()) { try { const r = await humbleTest.browserQueries([q], { useRollups: ${useRollups}, batch: ${batchOn}, cold: ${cold} && j === 0 && ${i === 0}, results: ${results} });
          out.push({ id: q.id, rows: r.results[0].rows, meter: r.meter }); } catch (e) { out.push({ id: q.id, error: String(e && e.stack || e) }); } }
        return out; })()`);
      for (const x of r) {
        for (const [k, v] of Object.entries(x.meter ?? {})) meter[k] = (meter[k] ?? 0) + v;
        res.push({ id: x.id, rows: x.rows, error: x.error });
      }
    }
    writeFileSync(`${out}.${name}.json`, JSON.stringify(res));
    console.log(JSON.stringify({ pass: name, queries: res.length, errors: res.filter((x) => x.error).length, firstError: res.find((x) => x.error)?.error?.slice(0, 300), seconds: (Date.now() - t0) / 1000, ...meter }));
  };
  await open();
  await sleep(1500); // let the dashboard's own first view settle
  await pass("cold", true, false);
  await open();
  await pass("idb", false, false); // fresh page: chunks from IndexedDB, then memory
  await pass("mem", false, false); // decoded chunks from memory
  await pass("results", false, true); // result cache
  ws.close();
} finally {
  try { chrome.kill("SIGKILL"); } catch {}
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
