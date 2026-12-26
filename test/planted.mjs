// Shows that the tests of the Worker notice mistakes: makes a copy with one small bug at a time and runs the suite that
// has to fail; one in core/ also needs cargo, for a new hbcore.wasm. The same for the VPS binary:
// targets/vps/test/planted.mjs; the mistakes in core/rules are in both lists.
//   node test/planted.mjs [part of a name ...]
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// [name, file, the text, what replaces it, the suite of test.mjs]
const PLAIN = [
  ["none", "src/core/engine.ts", "", "", "crash"],
  ["the reply before the write", "src/adapters/do/sitelog.ts", "    await this.settle(s.durable);\n    await this.schedule();\n    if (!this.o.virtual) this.addActive(t0, this.now());", "    this.settle(s.durable).catch(() => {});\n    await this.schedule();", "crash"],
  ["the log kept when its events are packed", "src/adapters/do/storage.ts", 'this.q("DELETE FROM wal WHERE first + n - 1 <= ?", u);', "", "crash"],
  ["the log trimmed before the manifest", "src/core/engine.ts", "    if (!(await this.st.commit(s.version, next, rows)))", "    await this.st.trimLog(pos, nowUs);\n    if (!(await this.st.commit(s.version, next, rows)))", "crash"],
  ["record ids start again when the log is empty", "src/adapters/do/storage.ts", "r[0].first + r[0].n - 1 : 0, logPos)", "r[0].first + r[0].n - 1 : 0, 0)", "crash"],
  ["a referrer dropped from a list", "core/rules/src/channels.rs", ', "duck.ai",', ",", "rules"],
  ["of two names of equal length the other wins", "core/rules/src/traffic.rs", ".then(a.0.id.cmp(b.0.id))", ".then(b.0.id.cmp(a.0.id))", "rules"],
  ["a signature beats a named agent", "core/rules/src/traffic.rs", "filter(|n| n.class == b'A') {", "filter(|n| n.class == b'A' && signature.is_empty()) {", "rules"],
];
const HTTP = [
  ["bots counted once however many", "src/adapters/cloudflare/bots.ts", "(b.c.get(k) ?? 0) + 1", "1", "bots"],
  ["cloud networks count as people", "core/rules/src/networks.rs", "CLOUD.contains(&asn) ||", "", "bots"],
  ["one referrer in the wrong channel", "core/rules/src/channels.rs", '"news.ycombinator.com", ', "", "recorded"],
  ["an automated browser counts as a person", "core/rules/src/traffic.rs", "if w & 1 != 0 {", "if w & 4 != 0 {", "recorded"],
  ["the grouping `constructor` is looked up in Object", "src/core/text.ts", "new Map(Object.entries(o))", "({ get: (k: string) => (o as any)[k] }) as any", "odd"],
  ["a note's link rewritten", "src/core/notes.ts", "return s;", "return new URL(s).href;", "odd"],
  ["the previous period one day late", "src/core/v1.ts", "prevFromUs = localMidnight(prevFrom, tz)", "prevFromUs = localMidnight(addDays(prevFrom, 1), tz)", "recorded"],
];
const root = fileURLToPath(new URL("..", import.meta.url)), only = process.argv.slice(2);
let ok = true;
/** one lane works in one copy, one mistake after another; two suites with a `wrangler dev` never start together */
async function lane(bugs) {
  bugs = bugs.filter(([name]) => !only.length || only.some((o) => name.includes(o)));
  if (!bugs.length) return;
  const dir = mkdtempSync(join(tmpdir(), "humble-planted-"));
  for (const d of ["src", "test", "tracker", "public", "core", "targets/vps/test", "package.json", "tsconfig.json", "wrangler.jsonc"]) cpSync(join(root, d), join(dir, d), { recursive: true, filter: (p) => !/\/target(\/|$)/.test(p) });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  for (const [name, f, from, to, suite] of bugs) {
    const p = join(dir, f), src = readFileSync(p, "utf8"), t = Date.now();
    if (!src.includes(from)) throw new Error(`${name}: the text to change is not in ${f}`);
    writeFileSync(p, src.replace(from, () => to));
    if (f.startsWith("core/")) execFileSync(join(dir, "core/build.sh"), { stdio: "inherit" });
    let out = "";
    const code = await new Promise((done) => {
      const c = spawn("timeout", ["-k", "5", "300", process.execPath, join(dir, "test/test.mjs"), suite], { cwd: dir });
      for (const s of [c.stdout, c.stderr]) s.on("data", (b) => { out += b; });
      c.on("close", done);
    });
    const good = (code === 0) === (name === "none");
    ok &&= good;
    console.log(`${good ? "ok  " : "MISSED"} ${name} (${suite}, ${Math.round((Date.now() - t) / 1000)} s): ${(out.split("\n").slice(1).find((l) => /FAIL|differ|Error/.test(l)) ?? out.trim().split("\n").at(-1)).slice(0, 200)}`);
    writeFileSync(p, src);
    if (f.startsWith("core/")) cpSync(join(root, "core/hbcore.wasm"), join(dir, "core/hbcore.wasm"));
  }
  rmSync(dir, { recursive: true, force: true });
}
await Promise.all([lane(PLAIN), lane(HTTP)]);
process.exit(ok ? 0 : 1);
