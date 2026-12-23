// The package as a stranger gets it: installs the packed tarball with npx (empty HOME, empty npm cache) on a blank blog
// with --local, opens the blog once in Chrome and expects exactly one visitor. Then re-runs the install (the update) and
// expects the view, the keys and the settings to be there still. Exit 1 on any failure.
//   npm run pack && CHROME=/path/to/chrome node test/install-test.mjs cli/humble-analytics-0.6.1.tgz WORKDIR [PORT]
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { goto, launch, sleep } from "./chrome.mjs";

const [tgz, work, port = "8851"] = process.argv.slice(2);
if (!tgz || !work) { console.error("usage: node test/install-test.mjs TARBALL WORKDIR [PORT]"); process.exit(2); }
let fail = 0;
const ok = (c, what, extra) => { console.log(c ? "ok  " : "FAIL", what, c || extra === undefined ? "" : JSON.stringify(extra).slice(0, 600)); if (!c) fail++; };
const blog = resolve(work, "blog"), home = resolve(work, "home");
for (const d of [blog, home]) mkdirSync(d, { recursive: true });
const page = join(blog, "index.html"), SITE = "blog.example.com";
writeFileSync(page, "<!doctype html>\n<html>\n  <head>\n    <title>My blog</title>\n  </head>\n  <body><h1>Hello</h1></body>\n</html>\n");
const env = { ...process.env, HOME: home, npm_config_cache: resolve(work, "npm-cache"), CLAUDE_CONFIG_DIR: join(home, ".claude"), WRANGLER_SEND_METRICS: "false" };
const humble = (...args) => {
  const r = spawnSync("npx", ["--yes", "--package", resolve(tgz), "humble-analytics", ...args, "--json"], { cwd: blog, env, encoding: "utf8", timeout: 300_000 });
  try { return JSON.parse(r.stdout); } catch { return { ok: false, out: r.stdout.slice(-500), err: r.stderr.slice(-1500) }; }
};
const init = ["init", "--local", "--port", port, "--yes", "--agent", "none"];
const keys = () => JSON.parse(readFileSync(join(blog, ".humble/keys.json"), "utf8"));
const visitors = async () => {
  const r = await fetch(`http://127.0.0.1:${port}/_a/api/v1/overview`, { method: "POST", headers: { authorization: "Bearer " + keys().owner, connection: "close" }, body: JSON.stringify({ period: "today", filters: [] }) });
  return (await r.json()).totals;
};
const server = createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end(readFileSync(page)); }).listen(0, "127.0.0.1");
try {
  const a = humble(...init, "--site", SITE, "--tz", "Europe/Berlin", "--patch", "index.html");
  ok(a.ok, "the install finishes", a);
  ok(readFileSync(page, "utf8").includes("/_a/script.js"), "the snippet is in the page");
  const closed = await fetch(`http://127.0.0.1:${port}/_a/api/v1/overview`, { method: "POST", body: "{}" });
  ok(closed.status === 401, "the dashboard's data is private", closed.status);
  const b = await launch({ person: true });
  await goto(b, `http://127.0.0.1:${server.address().port}/`);
  for (let i = 0; i < 40 && (await visitors()).pageviews < 1; i++) await sleep(250);
  b.close();
  const t = await visitors();
  ok(t.visitors === 1 && t.pageviews === 1, "one visit is one visitor and one view", t);
  const before = readFileSync(join(blog, "humble.json"), "utf8"), k = JSON.stringify(keys());
  const u = humble(...init);
  ok(u.ok, "the update finishes", u);
  const t2 = await visitors();
  ok(t2.pageviews === 1, "the view is still there after the update", t2);
  ok(readFileSync(join(blog, "humble.json"), "utf8") === before && JSON.stringify(keys()) === k, "settings and keys are unchanged");
} catch (e) { ok(false, "no exception", String(e.stack ?? e)); }
humble("stop");
server.close();
console.log(fail ? `${fail} failed` : "all ok");
process.exit(fail ? 1 : 0);
