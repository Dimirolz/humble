// Shows that diff.mjs notices mistakes: builds copies of the server with one small bug each and compares every one with
// the recorded answers of the Worker.
//   node server/test/diff.mjs --events 6000 --requests 600 --record FILE && node server/test/planted.mjs FILE --events 6000 --requests 600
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
const [file, ...rest] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url)), dir = mkdtempSync(join(tmpdir(), "humble-planted-"));
cpSync(join(here, ".."), join(dir, "server"), { recursive: true, filter: (p) => !/\/target(\/|$)/.test(p) });
symlinkSync(join(here, "../../core"), join(dir, "core"));
let ok = true;
for (const [name, f, from, to] of BUGS) {
  const p = join(dir, "server", f), src = readFileSync(p, "utf8");
  if (src.split(from).length < 2) throw new Error(`${name}: the text to change is not in ${f}`);
  writeFileSync(p, src.replace(from, () => to));
  execFileSync("cargo", ["build", "-q"], { cwd: join(dir, "server"), stdio: ["ignore", "ignore", "inherit"] });
  writeFileSync(p, src);
  const r = spawnSync(process.execPath, [join(here, "diff.mjs"), "--replay", file, "--quiet", ...rest], { env: { ...process.env, HUMBLE_BIN: join(dir, "server/target/debug/humble") }, encoding: "utf8" });
  const good = (r.status === 0) === (name === "none");
  ok &&= good;
  console.log(`${good ? "ok  " : "FAIL"} ${name}: ${r.stdout.trim().split("\n").at(-1)}`);
}
rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
