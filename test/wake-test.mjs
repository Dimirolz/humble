// What a wake of the object costs, in the rows workerd's SQLite really reads (they are billed): it must not grow with the
// number of page titles a site has collected. Two sites with the same number of visits, one with 20 pages and one with
// 4,000; the Worker is restarted before each measurement, so the first request wakes the object.
//   node scripts/wake-test.mjs WORKDIR [PORT]     exit 1 on any failure
import { spawn } from "node:child_process";
import { mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [dir, port = "8848"] = process.argv.slice(2), work = resolve(dir), url = `http://127.0.0.1:${port}/_a/api`;
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const VISITS = 4000, SITES = { "few.test": 20, "many.test": VISITS };
let fail = 0;
const ok = (c, what, extra) => { console.log(c ? "ok  " : "FAIL", what, extra === undefined ? "" : JSON.stringify(extra)); if (!c) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dev;
async function start(virtual) {
  const out = openSync(join(work, "worker.log"), "a");
  const vars = { FLUSH_MS: 100, TEST_MODE: 1, VIRTUAL_TIME: virtual ? 1 : 0, SITES: Object.keys(SITES).join(","), TZ: "UTC", DASHBOARD_TOKEN: "test-token", PUBLIC_DASHBOARD: true, STORAGE: "do", OBJECTS: "do" };
  dev = spawn(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--port", port, "--ip", "127.0.0.1", "--persist-to", join(work, "state"), ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
    { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, detached: true, stdio: ["ignore", out, out] });
  for (let i = 0; i < 240; i++) { if (await fetch(url + "/health").then((r) => r.ok, () => false)) return; await sleep(250); }
  throw new Error("the worker did not start: " + join(work, "worker.log"));
}
async function stop() {
  const gone = new Promise((r) => dev.on("exit", r));
  process.kill(-dev.pid, "SIGTERM");
  await gone;
  for (let i = 0; i < 40 && await fetch(url + "/health").then(() => true, () => false); i++) await sleep(250);
}
async function call(path, body) {
  const r = await fetch(url + path, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { authorization: "Bearer test-token", "user-agent": UA, connection: "close" } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
}
const body = (site, i) => ({ d: site, u: `https://${site}/p${i % SITES[site]}`, s: "desktop", t: `Page ${i % SITES[site]}` });

try {
  const t0 = Date.now() - 3 * 86_400_000;
  await start(true);
  for (const site of Object.keys(SITES)) {
    const items = Array.from({ length: VISITS }, (_, i) => ({ body: JSON.stringify(body(site, i)), ua: UA, ip: `10.0.${i >> 8}.${i & 255}`, country: "NP", city: "", ts: (t0 + i * 1000) * 1000 }));
    for (let i = 0; i < VISITS; i += 1000) await call("/test/bulk?site=" + site, items.slice(i, i + 1000));
    await call(`/test/advance?site=${site}&t=${Date.now()}`);
    await call(`/test/pause?site=${site}&on=1`); // no compaction while rows are counted
  }
  await stop();
  const DO = {
    "a visit": (site) => call("/event", body(site, 7)),
    "a visit to a renamed page": (site) => call("/event", { ...body(site, 7), t: "Renamed" }),
    "an overview": (site) => call("/v1/overview?site=" + site, { period: "7d", filters: [] }),
  };
  for (const [what, run] of Object.entries(DO)) {
    await start(false);
    const read = {};
    for (const site of Object.keys(SITES)) {
      const r = await run(site);
      if (what === "an overview") ok(r.lists.path.rows.every((x) => x.title), `${site}: the pages have titles`);
      read[site] = (await call("/test/stats?site=" + site)).sql.rows_read;
    }
    await stop();
    ok(read["many.test"] <= read["few.test"] + 100, `a wake with ${what}: rows read do not grow with the titles`, read);
  }
} catch (e) { ok(false, String(e?.stack ?? e)); } finally { try { process.kill(-dev.pid, "SIGKILL"); } catch {} }
process.exit(fail ? 1 : 0);
