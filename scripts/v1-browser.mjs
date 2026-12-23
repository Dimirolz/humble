// The API v1 through the Solid dashboard's own adapter (dashboard-solid/src/data/adapter.ts) in headless
// Chrome: every case of scripts/v1-ref.mjs, cold (empty localStorage), then warm (the adapter sends the etag
// it kept; the server must answer {same: true} and the adapter return the kept copy). One page per (site,
// now), since the adapter takes both from the URL (?site=&now=, test mode). One Chrome, killed at the end.
//   node scripts/v1-browser.mjs CHROME_BIN BASE_URL CASES.json OUT [--token test-token]
// Writes OUT.cold.json and OUT.warm.json = [{id, answer|error}] for `v1-ref.mjs compare`.
import { spawn } from "node:child_process";
import { badCase } from "./v1-ref.mjs";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [bin, base, cf, out, ...rest] = process.argv.slice(2);
const token = rest.includes("--token") ? rest[rest.indexOf("--token") + 1] : "test-token";
const cases = JSON.parse(readFileSync(cf, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "v1b-"));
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
  const open = async (site, now) => {
    await cdp("Page.navigate", { url: "about:blank" });
    await sleep(100);
    await cdp("Page.navigate", { url: `${base}/?noboot&site=${encodeURIComponent(site)}&now=${now}#token=${token}` });
    for (let i = 0; i < 300; i++) {
      await sleep(50);
      if (await evalJs("!!window.humbleApi").catch(() => false)) {
        // count the {same: true} answers the adapter gets
        await evalJs(`(() => { window.__same = 0; const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a); try { const j = await r.clone().json(); if (j && j.same === true) window.__same++; } catch {} return r; }; return 1; })()`);
        await sleep(300); // the page's own first view
        return;
      }
    }
    throw new Error("dashboard did not load");
  };
  const groups = new Map();
  for (const c of cases) { const k = c.site + "|" + c.now; (groups.get(k) ?? groups.set(k, []).get(k)).push(c); }
  const cold = [], warm = [];
  let same = 0, overviews = 0;
  const t0 = Date.now();
  // a case body as the dashboard's Query (a custom range: period "custom" + from/to)
  const qOf = (b) => ({ period: b.from ? "custom" : b.period, ...(b.from ? { from: b.from, to: b.to } : {}), ...(b.granularity ? { granularity: b.granularity } : {}), filters: b.filters });
  const call = (c) => c.kind === "overview" ? `humbleApi.overview(${JSON.stringify(qOf(c.body))})`
    : c.kind === "list" ? `humbleApi.list(${JSON.stringify(qOf(c.body))}, ${JSON.stringify(c.body.dim)}, ${JSON.stringify({ limit: c.body.limit, search: c.body.search, channel: c.body.channel })})`
    : `humbleApi.realtime()`;
  const run = (cs) => evalJs(`(async () => { const out = []; for (const [id, f] of ${"["}${cs.map((c) => `[${JSON.stringify(c.id)}, () => ${call(c)}]`).join(",")}]) {
      try { const s0 = window.__same; const answer = await f(); out.push({ id, answer, same: window.__same - s0 }); } catch (e) { out.push({ id, error: String(e && e.message || e) }); } } return out; })()`);
  for (const cs of groups.values()) {
    await open(cs[0].site, cs[0].now);
    await evalJs(`(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("humble-ov")) localStorage.removeItem(k); return 1; })()`);
    cold.push(...(await run(cs)));
    await open(cs[0].site, cs[0].now); // a reload: the etags are in localStorage now
    const w = await run(cs);
    warm.push(...w);
    const ov = new Set(cs.filter((c) => c.kind === "overview" && !badCase(c)).map((c) => c.id)); // a 400 has no etag
    overviews += ov.size;
    same += w.filter((x) => ov.has(x.id) && x.same >= 1).length;
  }
  const byId = (a) => a.sort((x, y) => (x.id < y.id ? -1 : 1));
  writeFileSync(`${out}.cold.json`, JSON.stringify(byId(cold)));
  writeFileSync(`${out}.warm.json`, JSON.stringify(byId(warm)));
  console.log(JSON.stringify({ cases: cases.length, pages: groups.size * 2, errors: [...cold, ...warm].filter((x) => x.error && !/\b400\b/.test(x.error)).length, bad_400: [...cold, ...warm].filter((x) => x.error && /\b400\b/.test(x.error)).length, overviews, warm_same: same, seconds: (Date.now() - t0) / 1000 }));
  ws.close();
  process.exitCode = same === overviews ? 0 : 1; // every overview reloaded with its etag got `same`
} finally {
  try { chrome.kill("SIGKILL"); } catch {}
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
