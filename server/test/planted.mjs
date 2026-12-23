// Shows that diff.mjs and crash.mjs notice mistakes: builds copies of the server with one small bug each and compares
// every one with the recorded answers of the Worker, or crashes it.
//   node server/test/diff.mjs --events 6000 --requests 600 --record FILE && node server/test/planted.mjs FILE --events 6000 --requests 600
//   node server/test/planted.mjs crash --from 330
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BUGS = [
  ["none", "src/v1.rs", "", ""],
  ["the previous period one day late", "src/v1.rs", "prev_from_us = local_midnight(&prev_from, tz)", "prev_from_us = local_midnight(&add_days(&prev_from, 1), tz)"],
  ["a clock change ignored", "src/time.rs", "if us >= to {", "if us > 0 {"],
  ["one referrer in the wrong channel", "src/channels.rs", '"news.ycombinator.com", ', ""],
  ["the last event of the log not read", "src/site.rs", "tail: i.tail.iter().filter(", "tail: i.tail.iter().rev().skip(1).filter("],
  ["ties in lists sorted the other way", "src/agentq.rs", "cmp16(&x.key, &y.key)", "cmp16(&y.key, &x.key)"],
  ["a read token may annotate", "src/keys.rs", 'role == "owner" ||', 'role == "owner" || (role == "read" && grant == "annotate") ||'],
  ["private notes shown without a key", "src/api.rs", "list(&p.r.from, &p.r.to, all_notes)", "list(&p.r.from, &p.r.to, true)"],
];
const CRASH = [
  ["none", "src/log.rs", "", ""],
  ["the log not fsynced", "src/log.rs", ".and_then(|_| files::sync(&self.file, &self.path)) {", " {"],
  ["the manifest before the directory of its segments is safe", "src/site.rs", "if !c.segs.is_empty() {", "if false {"],
  ["the log position too low", "src/site.rs", "(man.log_pos, man.next_seq) = (f.pos,", "(man.log_pos, man.next_seq) = (f.pos - 2,"],
  ["the log trimmed before the manifest", "src/site.rs", "    fn commit_all(&self, c: Change) -> Res<()> {", "    fn commit_all(&self, c: Change) -> Res<()> { if let Some(f) = &c.fold { let _ = Log::trim(&self.dir.join(\"log\"), f.pos); }"],
  ["a refused batch left in the log", "src/log.rs", "if files::truncate(&self.file, &self.path, self.len).and_then(|_| self.file.sync_all()).is_err()", "if false"],
];
const [file, ...rest] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url)), dir = mkdtempSync(join(tmpdir(), "humble-planted-"));
cpSync(join(here, ".."), join(dir, "server"), { recursive: true, filter: (p) => !/\/target(\/|$)/.test(p) });
symlinkSync(join(here, "../../core"), join(dir, "core"));
let ok = true;
for (const [name, f, from, to] of file === "crash" ? CRASH : BUGS) {
  const p = join(dir, "server", f), src = readFileSync(p, "utf8");
  if (src.split(from).length < 2) throw new Error(`${name}: the text to change is not in ${f}`);
  writeFileSync(p, src.replace(from, () => to));
  execFileSync("cargo", ["build", "-q", ...(file === "crash" ? ["--features", "faults"] : [])], { cwd: join(dir, "server"), stdio: ["ignore", "ignore", "inherit"] });
  writeFileSync(p, src);
  const r = spawnSync(process.execPath, file === "crash" ? [join(here, "crash.mjs"), "power", "full", ...rest] : [join(here, "diff.mjs"), "--replay", file, "--quiet", ...rest], { env: { ...process.env, HUMBLE_BIN: join(dir, "server/target/debug/humble") }, encoding: "utf8" });
  const good = (r.status === 0) === (name === "none");
  ok &&= good;
  console.log(`${good ? "ok  " : "FAIL"} ${name}: ${r.stdout.trim().split("\n").at(-1)}`);
}
rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
