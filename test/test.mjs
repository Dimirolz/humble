// Runs the test suites that need nothing but Node (and, for `key-form`, a Chrome). Each suite that talks to a Worker
// gets its own fresh `wrangler dev` (local, test mode) on its own port. Build first: npm run build.
//   node test/test.mjs [suite ...]     no names: all of them; exit 1 if any fails
//   CHROME=/path/to/chrome                without it `key-form` is skipped
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "humble-test-"));
const nowUs = () => String(Date.now() * 1000);
const node = (...args) => ({ args });
const worker = (port, isPublic, args) => ({ port, isPublic, args });
const SUITES = {
  traffic: node("test/traffic-test.ts"),
  agents: node("--experimental-transform-types", "test/agents-test.ts"),
  side: node("test/side-test.ts"),
  titles: node("--experimental-transform-types", "test/titles-test.ts"),
  wake: node("test/wake-test.mjs", join(work, "wake"), "8848"),
  channels: node("test/channels-check.ts"),
  notes: worker(8841, true, (u) => ["test/notes-test.mjs", u]),
  agent: worker(8842, false, (u) => ["test/agent-test.mjs", u, "test-token"]),
  bots: worker(8843, true, (u) => ["test/bots-http.mjs", u, "a.test", nowUs()]),
  "access-public": worker(8846, true, (u) => ["test/access-matrix.mjs", u, "--public", "true", "--site", "a.test", "--test-mode"]),
  "access-private": worker(8847, false, (u) => ["test/access-matrix.mjs", u, "--public", "false", "--site", "a.test", "--test-mode"]),
  odd: worker(8849, false, (u) => ["test/odd-test.mjs", u]),
  // the answers of 0.7.0 to an invented stream and 1,564 requests
  recorded: node("targets/vps/test/diff.mjs", "--worker", "--replay", "test/data/v0.7.0/run.json.gz", "--events", "6000", "--requests", "600", "--port", "8850"),
  crash: node("--experimental-transform-types", "test/crash-test.mjs"),
  replace: node("test/replace-test.mjs", join(work, "replace")),
  installer: node("test/installer-test.mjs", join(work, "installer"), "8844"),
  "key-form": { ...node("test/key-form-test.mjs", join(work, "key-form"), "8845"), skip: !process.env.CHROME && "set CHROME to run it" },
};
const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };

async function run(name) {
  const s = SUITES[name], t0 = Date.now(), log = join(work, name + ".log");
  if (s.skip) return console.log(`skip ${name}: ${s.skip}`), true;
  let dev, args = s.args;
  if (s.port) {
    const url = `http://127.0.0.1:${s.port}/_a`, out = openSync(join(work, name + ".worker.log"), "w");
    const vars = { FLUSH_MS: 100, TEST_MODE: 1, SITES: "a.test,b.test", TZ: "Asia/Dubai", DASHBOARD_TOKEN: "test-token", PUBLIC_DASHBOARD: s.isPublic };
    dev = spawn(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--port", s.port, "--ip", "127.0.0.1", "--persist-to", join(work, name + ".state"),
      ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])].map(String), { cwd: root, env, detached: true, stdio: ["ignore", out, out] });
    let up = false;
    for (let i = 0; i < 120 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); up = await fetch(url + "/api/health").then((r) => r.ok, () => false); }
    if (!up) console.log(readFileSync(join(work, name + ".worker.log"), "utf8").slice(-2000));
    args = s.args(url);
  }
  const out = openSync(log, "w");
  const code = await new Promise((r) => spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", out, out] }).on("exit", r));
  if (dev) try { process.kill(-dev.pid, "SIGTERM"); } catch {}
  console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${Math.round((Date.now() - t0) / 1000)} s)`);
  if (code !== 0) console.log(readFileSync(log, "utf8").slice(-4000));
  return code === 0;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SUITES);
for (const n of names) if (!SUITES[n]) { console.error(`no suite ${n}; there are: ${Object.keys(SUITES).join(", ")}`); process.exit(2); }
let good = true;
// one after another: two `wrangler dev` starting in the same second collide on a socket
for (const n of names) good = (await run(n)) && good;
spawnSync("sleep", ["1"]);
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
process.exit(good ? 0 : 1);
