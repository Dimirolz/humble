// Shows that diff.mjs and crash.mjs notice mistakes: builds copies of the server with one small bug each and compares
// every one with the recorded answers of the Worker, or crashes it.
//   node targets/vps/test/diff.mjs --events 6000 --requests 600 --record FILE && node targets/vps/test/planted.mjs FILE --events 6000 --requests 600
//   node targets/vps/test/planted.mjs crash --from 330
//   node targets/vps/test/planted.mjs private        the same for private.mjs
//   node targets/vps/test/planted.mjs stateless      the same for core/app/tests/stateless.rs
//   node targets/vps/test/planted.mjs parallel       the same for core/app/tests/parallel.rs
//   node targets/vps/test/planted.mjs memory         the same for the tests in src/alloc.rs
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BUGS = [
  ["none", "core/app/src/v1.rs", "", ""],
  ["the previous period one day late", "core/app/src/v1.rs", "prev_from_us = local_midnight(&prev_from, tz)", "prev_from_us = local_midnight(&add_days(&prev_from, 1), tz)"],
  ["a clock change ignored", "core/app/src/time.rs", "if us >= to {", "if us > 0 {"],
  ["one referrer in the wrong channel", "core/rules/src/channels.rs", '"news.ycombinator.com", ', ""],
  ["cloud networks count as people", "core/rules/src/networks.rs", "CLOUD.contains(&asn) ||", ""],
  ["an automated browser counts as a person", "core/rules/src/traffic.rs", "if w & 1 != 0 {", "if w & 4 != 0 {"],
  ["the last event of the log not read", "core/app/src/site.rs", "self.evs.get_or_init(|| events(&self.recs))", "self.evs.get_or_init(|| { let mut v = events(&self.recs); v.pop(); v })"],
  ["ties in lists sorted the other way", "core/app/src/agentq.rs", "cmp16(&x.key, &y.key)", "cmp16(&y.key, &x.key)"],
  ["a read token may annotate", "core/app/src/keys.rs", 'role == "owner" ||', 'role == "owner" || (role == "read" && grant == "annotate") ||'],
  ["private notes shown without a key", "core/app/src/api.rs", "list(&p.r.from, &p.r.to, all_notes)", "list(&p.r.from, &p.r.to, true)"],
];
const CRASH = [
  ["none", "targets/vps/src/log.rs", "", ""],
  ["the log not fsynced", "targets/vps/src/log.rs", ".and_then(|_| files::sync(&self.file, &self.path)) {", " {"],
  ["the manifest before the directory of its segments is safe", "targets/vps/src/store.rs", "dirs.iter().try_for_each(|d| files::sync_dir(d)) {", "dirs.iter().take(0).try_for_each(|d| files::sync_dir(d)) {"],
  ["the log position too low", "core/app/src/site.rs", "(man.log_pos, man.next_seq) = (f.pos,", "(man.log_pos, man.next_seq) = (f.pos - 2,"],
  ["the log trimmed before the manifest", "targets/vps/src/store.rs", "        files::write_new(&p, &manifest)", "        let _ = Log::trim(&self.dir.join(\"log\"), pos);\n        files::write_new(&p, &manifest)"],
  ["a refused batch left in the log", "targets/vps/src/log.rs", "if files::truncate(&self.file, &self.path, self.len).and_then(|_| self.file.sync_all()).is_err()", "if false"],
];
const STATELESS = [
  ["none", "core/app/src/site.rs", "", ""],
  ["a commit over somebody else's", "core/app/tests/mem/mod.rs", "let ok = db.manifests.get(&site).map(|m| &m.0) == expect.as_ref();", "let ok = expect.is_some() || true;"],
  ["two writers may choose one object name", "core/app/src/site.rs", "hex(&self.env.random()[..4])", "0"],
  ["objects deleted though the commit may have happened", "core/app/src/site.rs", "manifest: man.text() }).await? {", "manifest: man.text() }).await.unwrap_or(Reply::Swapped(false)) {"],
  ["two salts for one day", "core/app/src/site.rs", "if let Reply::Swapped(true) = self.io.one(Op::Swap { key: key.clone()", "if let Reply::Swapped(_) = self.io.one(Op::Swap { key: key.clone()"],
  ["the ids forgotten while the day's salt is there", "core/app/src/site.rs", "Reply::Doc(None)))", "Reply::Doc(_)))"],
  ["ids made up without the day", "core/hbcore/src/day.rs", "&(day as u32).to_be_bytes()", "&[0; 4]"],
  ["a note lost when two are written at once", "core/app/src/notes.rs", "Reply::Swapped(true)", "Reply::Swapped(_)"],
];
const PARALLEL = [
  ["none", "core/app/src/crew.rs", "", ""],
  ["two threads may take the same piece", "core/app/src/crew.rs", "next.fetch_add(1, Ordering::Relaxed)", "{ let i = next.load(Ordering::Relaxed); std::hint::spin_loop(); next.store(i + 1, Ordering::Relaxed); i }"],
  ["one thread's sum lost", "core/app/src/serve.rs", "sums.for_each(|s| sum.join(s));", "sums.skip(1).for_each(|s| sum.join(s));"],
  ["the slices of an open day overlap", "core/hbcore/src/api.rs", "(i + 1) * FULL_HI / n))", "((i + 1) * FULL_HI / n + FULL_HI / 64).min(FULL_HI)))"],
  ["every slice adds the day's filter blocks", "core/hbcore/src/api.rs", "filter(|_| lo == 0)", "filter(|_| lo < u32::MAX)"],
  ["the parts of a filter block in the order they were ready", "core/app/src/serve.rs", "made.sort_unstable_by_key(|m| m.0);", ""],
];
const PRIVATE = [
  ["none", "core/app/src/api.rs", "", ""],
  ["the browser's name in a log line", "core/app/src/api.rs", "        let (sorted, rec) = match core::sort(", "        (self.env.log)(&String::from_utf8_lossy(facts.ua));\n        let (sorted, rec) = match core::sort("],
  ["the address in the warning", "targets/vps/src/host.rs", "a page view came without", "a page view came through {peer} without"],
  ["the key in a log line", "targets/vps/src/host.rs", "        let trusted = cfg.trusted(peer);", "        let trusted = cfg.trusted(peer);\n        eprintln!(\"{:?}\", req.header(\"authorization\"));"],
  ["the address in the stored view", "targets/vps/src/log.rs", "    o.extend_from_slice(&r.data);", "    o.extend_from_slice(&r.data);\n    o.extend_from_slice(b\"203.0.113.77\");"],
];
const MEMORY = [
  ["none", "targets/vps/src/alloc.rs", "", ""],
  ["a block given back stays in the list", "targets/vps/src/alloc.rs", "heap.free(self.pop(i), size_of_list(i), ALIGN)", "heap.free(self.first[i].get(), size_of_list(i), ALIGN)"],
  ["used memory handed out as zeroed", "targets/vps/src/alloc.rs", "if !p.is_null() && !is_big(l) {", "if false {"],
  ["the blocks of some lists too small", "targets/vps/src/alloc.rs", "(i - 64) % 4 + 5)", "(i - 64) % 4 + 4)"],
  ["a block that shrinks keeps half", "targets/vps/src/alloc.rs", "l.size().min(size));", "l.size().min(size) / 2);"],
  ["a thread that ends gives back blocks it still has", "targets/vps/src/alloc.rs", "            self.give_back(i, self.len[i].get());", "            let p = self.first[i].get();\n            self.give_back(i, self.len[i].get());\n            if !p.is_null() { unsafe { heap().free(p, size_of_list(i), ALIGN) } }"],
];
const [file, ...rest] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url)), dir = mkdtempSync(join(tmpdir(), "humble-planted-"));
for (const d of ["core", "targets/vps"]) cpSync(join(here, "../../..", d), join(dir, d), { recursive: true, filter: (p) => !/\/target(\/|$)/.test(p) });

let ok = true;
for (const [name, f, from, to] of { crash: CRASH, stateless: STATELESS, parallel: PARALLEL, private: PRIVATE, memory: MEMORY }[file] ?? BUGS) {
  const p = join(dir, f), src = readFileSync(p, "utf8");
  if (src.split(from).length < 2) throw new Error(`${name}: the text to change is not in ${f}`);
  writeFileSync(p, src.replace(from, () => to));
  const core = file === "stateless" || file === "parallel";
  if (!core && file !== "memory") execFileSync("cargo", ["build", "-q", ...(file === "crash" ? ["--features", "faults"] : [])], { cwd: join(dir, "targets/vps"), stdio: ["ignore", "ignore", "inherit"] });
  // a mistake in the allocator may hang: `timeout` stops cargo and the test it started, a signal to cargo only cargo
  const [cmd, args, cwd] = file === "memory" ? ["timeout", ["-k", "5", "120", "cargo", "test", "-q", "alloc::"], join(dir, "targets/vps")] : core ? ["cargo", ["test", "-q", "-p", "hbapp", "--test", file], join(dir, "core")] : [process.execPath, file === "crash" ? [join(here, "crash.mjs"), "power", "full", ...rest] : file === "private" ? [join(here, "private.mjs"), ...rest] : [join(here, "diff.mjs"), "--replay", file, "--quiet", ...rest]];
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, HUMBLE_BIN: join(dir, "targets/vps/target/debug/humble") }, encoding: "utf8", });
  writeFileSync(p, src);
  const good = (r.status === 0) === (name === "none");
  ok &&= good;
  console.log(`${good ? "ok  " : "FAIL"} ${name}: ${r.stdout.trim().split("\n").at(-1)}`);
}
rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
