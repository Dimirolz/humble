// Loads the real dashboard (public/<prefix>/index.html, the Solid build) in headless Chrome over raw CDP and
// times it: a fresh profile per run (cold: empty HTTP cache and localStorage), DevTools network presets, then
// the same URL again in that profile (warm: HTTP cache revalidation + the overview's etag). One JSON line per load:
//   drawn_ms   navigation start -> the answer on screen (App.tsx mark "drawn", next animation frame)
//   held_ms    warm: navigation start -> this browser's copy on screen (before the request returns)
//   bytes      encoded bytes over the wire (headers excluded), requests = their count, urls = what was fetched
//   do         with DO_STATS=site (test mode): the site object's counters for the load (as napkin/run.mjs)
//   node scripts/v04-measure.mjs CHROME_BIN BASE_URL '<runs json>' REPEATS
// run: {"q": "p=30d&now=...", "net": "none|fast4g|slow4g", "warm": 1, "pre": "fxclear|drop"}
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NET = {
  none: null,
  fast4g: { latency: 60 * 2.75, downloadThroughput: (9 * 1000 * 1000 / 8) * 0.9, uploadThroughput: (1.5 * 1000 * 1000 / 8) * 0.9 },
  slow4g: { latency: 150 * 3.75, downloadThroughput: (1.6 * 1000 * 1000 / 8) * 0.9, uploadThroughput: (750 * 1000 / 8) * 0.9 },
};
const [bin, base, runsJson, reps = "3"] = process.argv.slice(2);
const token = process.env.TOKEN ?? "test-token";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const doStats = async () => {
  if (!process.env.DO_STATS) return null;
  const j = await (await fetch(`${base}/api/test/stats?site=${process.env.DO_STATS}&reset=1`, { headers: { authorization: "Bearer " + token } })).json();
  return { requests: j.requests, query_requests: j.query_requests, rows_read: j.sql.rows_read, rows_written: j.sql.rows_written, query_core_ms: Math.round(j.query_core_ms ?? 0),
    query_wall_ms: Math.round(j.query_wall_ms ?? 0), fxc_hits: j.sql.fxc_hits, fxc_mem_hits: j.sql.fxc_mem_hits, fxc_misses: j.sql.fxc_misses, fxc_puts: j.sql.fxc_puts, active_ms: j.active_ms?.["0"] };
};

async function session(run) {
  const dir = mkdtempSync(join(tmpdir(), "v04m-"));
  const chrome = spawn(bin, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) { await sleep(100); const f = join(dir, "DevToolsActivePort"); if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0]; }
    if (!port) throw new Error("chrome did not start");
    let page;
    for (let i = 0; i < 50 && !page; i++) { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); if (!page) await sleep(100); }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0;
    const pending = new Map();
    const net = new Map();
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
      const p = d.params;
      if (d.method === "Network.requestWillBeSent" && !p.request.url.startsWith("data:")) net.set(p.requestId, { url: p.request.url.replace(base, "").replace(/#.*/, ""), bytes: 0 });
      if (d.method === "Network.responseReceived" && net.has(p.requestId)) net.get(p.requestId).status = p.response.status;
      if (d.method === "Network.loadingFinished" && net.has(p.requestId)) net.get(p.requestId).bytes = p.encodedDataLength;
    };
    const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; pending.set(i, (d) => (d.error ? j(new Error(method + ": " + d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (js) => (await cdp("Runtime.evaluate", { expression: js, returnByValue: true })).result.value;
    await cdp("Page.enable");
    await cdp("Network.enable");
    if (NET[run.net]) await cdp("Network.emulateNetworkConditions", { offline: false, ...NET[run.net] });
    if (run.pre && process.env.DO_STATS) await fetch(`${base}/api/test/${run.pre}?site=${process.env.DO_STATS}`, { headers: { authorization: "Bearer " + token } });
    const out = [];
    for (const phase of run.warm ? ["cold", "warm"] : ["cold"]) {
      await cdp("Page.navigate", { url: "about:blank" });
      await sleep(300);
      await doStats();
      net.clear();
      await cdp("Page.navigate", { url: `${base}/?${run.q}#token=${token}` });
      let r = null;
      for (let i = 0; i < 1200 && !r; i++) { await sleep(50); try { r = await evalJs("window.__humble_drawn ? {drawn: window.__humble_drawn, held: window.__humble_held ?? null} : null"); } catch {} }
      await sleep(1000); // late requests (none expected) and the localStorage write
      const reqs = [...net.values()];
      out.push({ ...run, phase, drawn_ms: r ? Math.round(r.drawn) : null, held_ms: r?.held ? Math.round(r.held) : null, error: r ? undefined : "timeout",
        bytes: reqs.reduce((a, x) => a + x.bytes, 0), requests: reqs.length, urls: reqs.map((x) => `${x.status} ${x.url.slice(0, 60)} ${x.bytes}`), do: await doStats() });
    }
    ws.close();
    return out;
  } finally {
    try { chrome.kill("SIGKILL"); } catch {}
    await sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const run of JSON.parse(runsJson)) for (let k = 0; k < +reps; k++) for (const o of await session(run)) console.log(JSON.stringify({ rep: k, ...o }));
