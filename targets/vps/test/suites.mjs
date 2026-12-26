// Runs the HTTP suites of the Cloudflare product (test/) against the VPS binary, all at once, each on its own data.
//   node targets/vps/test/suites.mjs [name ...]
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "./server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const SUITES = {
  notes: [true, (u) => ["test/notes-test.mjs", u]],
  agent: [false, (u) => ["test/agent-test.mjs", u, "test-token"]],
  bots: [true, (u) => ["test/bots-http.mjs", u, "a.test", String(Date.now() * 1000)]],
  "access-public": [true, (u) => ["test/access-matrix.mjs", u, "--public", "true", "--site", "a.test", "--test-mode"]],
  "access-private": [false, (u) => ["test/access-matrix.mjs", u, "--public", "false", "--site", "a.test", "--test-mode"]],
  odd: [false, (u) => ["test/odd-test.mjs", u]],
};
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SUITES);
const ok = await Promise.all(names.map(async (n, i) => {
  const [pub, args] = SUITES[n];
  const s = await start(8861 + i, { config: { public: pub } });
  let out = "";
  const code = await new Promise((r) => {
    const c = spawn(process.execPath, args(s.url), { cwd: root });
    c.stdout.on("data", (d) => (out += d)), c.stderr.on("data", (d) => (out += d)), c.on("exit", r);
  });
  await s.kill();
  console.log(`${code === 0 ? "ok  " : "FAIL"} ${n}`);
  if (code !== 0) console.log(out.slice(-5000), "\nserver:", s.out().slice(-2000));
  rmSync(s.dir, { recursive: true, force: true });
  return code === 0;
}));
process.exit(ok.every(Boolean) ? 0 : 1);
