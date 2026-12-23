// Starts the VPS binary on an empty data directory for a test: the same two sites, time zone and owner key as test/test.mjs.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BIN = process.env.HUMBLE_BIN ?? join(dirname(fileURLToPath(import.meta.url)), "../target/debug/humble");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function config(o = {}) {
  return { format: 1, sites: ["a.test", "b.test"], tz: "Asia/Dubai", public: false, listen: "127.0.0.1:8787", owner_sha256: createHash("sha256").update(o.token ?? "test-token").digest("hex"), trusted_proxies: ["127.0.0.0/8"], url_params: [], bot_networks: "cloud", ...o.config };
}
/** o.cpus: the only cores it may use, from the start, so that it knows how many it has. {url, dir, child, out(), kill(signal), exit: Promise<code>} */
export async function start(port, o = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "humble-vps-"));
  if (!existsSync(join(dir, "config.json"))) {
    mkdirSync(join(dir, "sites"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify(config(o)));
  }
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) throw new Error(`port ${port} is taken: is a server of an earlier run still there?`);
  const run = [...(o.cpus ? ["taskset", "-c", o.cpus.join(",")] : []), o.bin ?? BIN, "serve", "--data", dir, "--listen", `127.0.0.1:${port}`, ...(o.args ?? [])];
  const child = spawn(run[0], run.slice(1), { env: { ...process.env, HUMBLE_TEST_MODE: o.test === false ? "0" : "1", ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d)), child.stderr.on("data", (d) => (out += d));
  const exit = new Promise((r) => child.on("exit", (code, sig) => r(sig ?? code)));
  const stop = () => child.kill("SIGKILL"); // a test that fails leaves no server behind
  process.once("exit", stop), exit.then(() => process.off("exit", stop));
  let done = false;
  exit.then(() => (done = true));
  const url = `http://127.0.0.1:${port}/_a`;
  let up = false;
  for (let i = 0; i < 400 && !up && !done; i++) { up = await fetch(url + "/api/health").then((r) => r.ok, () => false); if (!up) await wait(25); }
  if (!up && !o.mayFail) throw new Error("the server did not start: " + out);
  return { url, dir, child, up, exit, out: () => out, kill: async (sig = "SIGKILL") => { if (!done) child.kill(sig); return exit; } };
}
