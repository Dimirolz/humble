#!/usr/bin/env python3
"""Mutation test of the Rust port's test harness (port of go-columnar-v3/scripts/mutation.py): inject
one realistic bug at a time and record which mechanism notices. The A mutants are Go's 66, translated
to the Rust code line for line (same names and descriptions); the B mutants are bugs in the Stage B
code (bucket cache, const-generic kernel, AVX2 and per-width unpack, mmap) and run with the B
feature set. Usage:
  scripts/mutation.py --check                  every pattern matches exactly once
  scripts/mutation.py OUT.json [name ...]      run (resumable), optionally only the named mutants

Each mutant is applied to one scratch copy of the crate (/tmp/runs/mut-src, refreshed at
start), built into a shared target dir, run through the mechanisms, then reverted. The original tree
is never modified. A mutant that fails to compile is caught by the compiler (a Rust-only mechanism)
when it is listed in COMPILER; any other compile failure is a broken translation (invalid).
"""
import json, os, shutil, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = '/tmp/runs/mut-src'
TARGET = '/tmp/runs/mut-target'
TMP = '/tmp/runs/mut-tmp'
HARNESS = '/tmp/runs/harness3.test'
S = 'store/src/'
B_STORE = 'bucket,kernel,simd,widths,mmap'
B_CLI = ','.join('hstore/' + f for f in B_STORE.split(','))

M = [
 # ---- durability (Go: log.go, fs.go, store.go) ----
 ("wal-no-fsync", "acked without fsync", S+"log.rs",
  'failpoint("wal-before-fsync");\n        active.sync()?;', 'failpoint("wal-before-fsync");'),
 ("atomic-no-file-fsync", "manifest/segments renamed before their data is durable", S+"fs.rs",
  'f.write(data)?;\n    f.sync()?;\n    drop(f);', 'f.write(data)?;\n    drop(f);'),
 ("atomic-no-dirsync", "rename not made durable", S+"fs.rs",
  'fs.sync_dir(&dir_of(path))\n}', 'let _ = dir_of(path);\n    Ok(())\n}'),
 ("part-no-fsync", "part renamed before its data is durable", S+"store.rs",
  'failpoint("part-before-fsync");\n            f.sync()?;', 'failpoint("part-before-fsync");'),
 # Go syncs each written site directory; Rust does it in sync_part_dirs (plus the parts dir).
 ("parts-no-dirsync", "part names not durable before the manifest", S+"store.rs",
  'self.fs.sync_dir(&join(&self.parts_dir(), &hex_site(site)))?;', 'let _ = site;'),
 ("seg-no-dirsync", "new log segment name not durable", S+"log.rs",
  'failpoint("seg-create-before-dirsync");\n        self.fs.sync_dir(&self.dir)?;', 'failpoint("seg-create-before-dirsync");'),
 ("no-torn-truncate", "recovery appends after a torn tail", S+"log.rs",
  'fh.truncate((SEG_HEADER_SIZE + n) as u64)?;\n', ''),
 # Go: sort.Search(.. m.lsn[i] > w); Rust: partition_point(l <= w).
 ("watermark-off-by-one", "compaction cut off by one LSN", S+"mem.rs",
  'self.lsn.partition_point(|&l| l <= w)', 'self.lsn.partition_point(|&l| l < w)'),
 ("tail-not-trimmed", "compacted rows stay in the tail: double count", S+"store.rs",
  'if n == 0 {\n                continue;\n            }\n            g.tail_rows -= n;', 'if n >= 0 {\n                continue;\n            }\n            g.tail_rows -= n;'),
 ("compress-active", "active segment compressed and removed", S+"log.rs",
  'if s.zst || s.seq >= active_seq {', 'if s.zst {'),
 ("tomb-not-replayed", "delete forgotten after restart", S+"store.rs",
  'apply_tombstone(g, r.tomb);\n                        changed = true;', 'changed = true;'),
 ("gc-ignores-lsn", "log GC also removes events newer than the tombstone", S+"store.rs",
  'r.lsn < t.lsn && t.covers(&r.ev.site, r.ev.ts)', 't.covers(&r.ev.site, r.ev.ts)'),
 ("no-frame-crc", "log frame CRC not checked", S+"log.rs",
  'if crc(p) != c {\n            return (off, Ok(()));\n        }', 'let _ = c;'),
 # Go drops s.mu.Lock(). In Rust the tail is inside the RwLock: the closest edit (a read lock) cannot
 # mutate it, so the compiler rejects the mutant.
 ("no-lock-ondurable", "tail published without the lock", S+"store.rs",
  'let mut g = self.mu.write();\n            for r in recs {', 'let mut g = self.mu.read();\n            for r in recs {'),
 # Go drops sn.refs.Add(1). In Rust every View holds an Arc<Part>: dropping the snapshot handle at
 # once is the closest edit, and it changes nothing (see EQUIVALENT).
 ("reader-no-ref", "reader does not pin its snapshot", S+"store.rs",
  'let (_sn, views) = self.snapshot_read(&q.site)?;\n        let st = if c.sessions', 'let (_, views) = self.snapshot_read(&q.site)?;\n        let st = if c.sessions'),
 # ---- sessions, stitching, tail merge ----
 ("gap-off-by-one", "session gap boundary", S+"mem.rs",
  'ts[r] - ts[r - 1] > GAP_US', 'ts[r] - ts[r - 1] >= GAP_US'),
 ("stitch-gap-off-by-one", "cross-midnight gap boundary", S+"stitch.rs",
  'b.first[ib] - a.last[ia] <= GAP_US', 'b.first[ib] - a.last[ia] < GAP_US'),
 ("stitch-entry-not-kept", "empty first fragment loses the entry page", S+"stitch.rs",
  'if c.pv == 0 {\n                            c.entry = inn(d.get(e.entry[ib] as usize));\n                        }\n', ''),
 ("chain-double-count", "crossing session counted once per day", S+"scan.rs",
  'ch = chain_id[ccur];\n                ci = ccur as isize;', 'ch = -1;\n                ci = -1;\n                let _ = &chain_id;'),
 ("merge-tie", "equal timestamps reordered by the tail merge", S+"mem.rs",
  'b_ts.as_ref().unwrap()[i] <= m.ts[mo]', 'b_ts.as_ref().unwrap()[i] < m.ts[mo]'),
 ("exit-from-first", "exit page of a fragment is its first page", S+"mem.rs",
  't.exit[f] = path[r];', 'if t.pv[f] == 0 {\n                t.exit[f] = path[r];\n            }'),
 # ---- time zones and buckets (A loop: the B kernel has its own copy, see b-* mutants) ----
 ("dst-first-offset", "bucket uses the day's first offset across a DST change", S+"scan.rs",
  'if !single_zone {', 'if false {'),
 ("bucket-utc", "buckets in UTC instead of local time", S+"scan.rs",
  'let lt = t + off;\n                        if cfg!(feature = "bucket") {\n                            // Stage B',
  'let lt = t;\n                        let _ = off;\n                        if cfg!(feature = "bucket") {\n                            // Stage B'),
 ("week-start", "weeks start on Sunday", S+"query.rs",
  'const MON: i64 = -3 * DAY_US;', 'const MON: i64 = -4 * DAY_US;'),
 ("contains-as-prefix", "contains behaves as prefix", S+"query.rs",
  '"contains" => contains(s, values[0].as_bytes()),', '"contains" => s.starts_with(values[0].as_bytes()),'),
 ("union-no-dedupe", "visitors not deduplicated across days", S+"scan.rs",
  'n += ((!x & m) >> (g & 63)) as i64;', 'n += 1;'),
 ("funnel-chain-reset", "funnel state lost across midnight", S+"analysis.rs",
  'tr.next.push(run(f, ccur as isize, inn) as u8);', 'tr.next.push(inn.max(run(f, ccur as isize, 0)) as u8);'),
 ("retention-utc-week", "retention weeks in UTC", S+"analysis.rs",
  'let w = (floor_local(b.ts[r] + off, WEEK_US) - first_week) / WEEK_US;', 'let _ = off;\n                let w = (floor_local(b.ts[r], WEEK_US) - first_week) / WEEK_US;'),
 # ---- v3 ----
 # The pread path (A); the mmap path is b-mmap-crc.
 ("no-part-crc-v3", "v3 section CRC not checked", S+"part.rs",
  'self.f.read_at(rb, self.data_off + s.off).map_err(|e| e.ctx(format!("{}: section {i}", self.path)))?;\n        }\n        if crc(rb) != s.crc {',
  'self.f.read_at(rb, self.data_off + s.off).map_err(|e| e.ctx(format!("{}: section {i}", self.path)))?;\n        }\n        if false {'),
 ("rebuild-ignores-tomb-v3", "rebuild resurrects deleted events", S+"rebuild.rs",
  'KIND_TOMB => rt.tombs.push(r.tomb.clone().unwrap()),', 'KIND_TOMB => {}'),
 ("rebuild-tomb-ignores-lsn", "rebuild also drops events newer than the tombstone", S+"rebuild.rs",
  'tombs.iter().any(|t| lsn < t.lsn && t.covers(site, ts))', 'tombs.iter().any(|t| { let _ = lsn; t.covers(site, ts) })'),
 ("spill-order", "spilled frames replayed after the buffered ones: LSN order lost", S+"rebuild.rs",
  'for chunk in [&head[..], &d.buf[..]] {', 'for chunk in [&d.buf[..], &head[..]] {'),
 ("spill-keeps-buffer", "spilled buffer not dropped: events twice", S+"rebuild.rs",
  'self.used -= d.buf.len();\n            d.buf = vec![];', 'self.used -= d.buf.len();'),
 ("spill-overwrites", "second spill of a day truncates the first", S+"rebuild.rs",
  'fs.open_append(&d.path)?', 'fs.create(&d.path)?'),
 ("spill-size-unchecked", "short spill file not noticed", S+"rebuild.rs",
  'if head.len() as u64 != d.spilled {', 'if false {'),
 ("tmp-not-cleared", "spill files of an interrupted rebuild stay forever", S+"store.rs",
  's.clear_tmp();\n        let mut streaming', 'let mut streaming'),
 ("mark-claims-too-much", "mark claims the batch it is in as durable", S+"log.rs",
  'append_mark(&mut payload, lsn, self.synced);', 'append_mark(&mut payload, lsn, lsn - 1);'),
 ("no-mark-proof", "mid-segment flip treated as a torn tail", S+"log.rs",
  'if proof {', 'if false && proof {'),
 ("no-close-mark", "clean shutdown leaves the final batch unprotected", S+"log.rs",
  'if self.shared.err().is_none() && self.marked < self.synced {', 'if false {'),
 ("refuse-after-mutating", "watermark refusal comes after the truncate", S+"log.rs",
  '            if maxl < after {\n                return Err(Error::corrupt(format!("segment {}: bad frame at offset {}, below the manifest watermark {after}", s.name, n + SEG_HEADER_SIZE)));\n            }\n', ''),
 ("scrub-ignores-crc", "scrub accepts a damaged compressed segment", S+"log.rs",
  'if c != u32::from_le_bytes(tr[12..16].try_into().unwrap()) {', 'if false {'),
 ("gc-no-trailer", "log GC rewrites a segment with no trailer checksum", S+"log.rs",
  'append_seg_trailer(&mut c);\n        out = c;', 'out = c;'),
 # unpack32_scalar (A); with feature widths the per-width copy runs instead (b-widths-per).
 ("unpack-base", "multi-value unpack forgets the base", S+"enc.rs",
  '*o = ((v & mask) as u32).wrapping_add(base);\n            v >>= w;', '*o = (v & mask) as u32;\n            v >>= w;'),
 ("unpack-advance", "multi-value unpack advances one value short", S+"enc.rs",
  'i += per;\n        bit += per * w;', 'i += per;\n        bit += (per - 1) * w;'),
 ("sparse-base", "sparse decode forgets the base", S+"enc.rs",
  'let x = (((v >> (bit & 7)) & mask) as u32).wrapping_add(base as u32);', 'let x = ((v >> (bit & 7)) & mask) as u32;'),
 ("sparse-no-validate", "sparse decode returns no maximum, bad codes reach a table", S+"enc.rs",
  'm = m.max(x);', 'let _ = x;'),
 ("sparse-remap-all", "prop group remaps rows that were not decoded", S+"scan.rs",
  'if has_f {\n                    // Only the selected rows are decoded', 'if false {\n                    // Only the selected rows are decoded'),
 ("select-keeps-all", "filter selection keeps every row", S+"scan.rs",
  'n += table[c as usize] as usize;', 'n += 1;\n        let _ = c;'),
 ("refine-noop", "second filter ignored", S+"scan.rs",
  'n += table[codes[r as usize] as usize] as usize;', 'n += 1;\n        let _ = codes;'),
 ("sel-frag-boundary", "selected rows of the next fragment counted in this one", S+"scan.rs",
  '(sel[e] as usize) < pz {\n                    e += 1;\n                }\n                pa = sel_cur;\n                pz = e;\n                sel_cur = e;\n                if pa == pz {\n                    continue;\n                }\n            }\n            for pos in pa..pz {',
  '(sel[e] as usize) <= pz {\n                    e += 1;\n                }\n                pa = sel_cur;\n                pz = e;\n                sel_cur = e;\n                if pa == pz {\n                    continue;\n                }\n            }\n            for pos in pa..pz {'),
 ("block-first-frag", "fragment numbers restart in every block: chains land on wrong sessions", S+"part.rs",
  'first_row: rsum, first_frag: fsum });', 'first_row: rsum, first_frag: 0 });'),
 # Go stops counting (`_ = n`); Rust's counter starts at -1, so the faithful edit is to number only
 # the first key: every user then shares dense number 0.
 ("dense-index-collapse", "two users share a dense number", S+"index.rs",
  'if n < 0 || c.key != prev {', 'if n < 0 {'),
 # ---- rollups ----
 ("rollup-edge-in-counters", "edge fragments folded into session counters: chains double count", S+"rollup.rs",
  'if edge >= 0 {\n                    rb.edges', 'if false {\n                    rb.edges'),
 ("rollup-chain-ignored", "rollup counts a chained edge fragment as its own session", S+"rollup.rs",
  'if ci >= 0 {\n                sc.chain_pairs.push((slot as u64) << 32 | chain.unwrap().chain[ci as usize] as u32 as u64);\n                return;\n            }',
  'let _ = ci;'),
 ("rollup-entry-no-override", "rollup ignores the chain's entry page", S+"rollup.rs",
  'g.ovr.as_ref().unwrap()[ci as usize] as usize', 'edges.entry[e] as usize'),
 ("rollup-partial-day", "rollup answers a day the range only partly covers", S+"rollup.rs",
  '    if q.from > day_start || q.to < day_start + DAY_US {\n        return Ok(None);\n    }\n', ''),
 ("rollup-cross-filter", "filter on another dimension ignored", S+"rollup.rs",
  ' || filter.map(|f| f.dim != gd).unwrap_or(false)', ''),
 ("rollup-many-values", "single group over several filter values double counts", S+"rollup.rs",
  'if only >= 0 {\n                            return Ok(None);\n                        }\n', ''),
 ("rollup-filter-unapplied", "allowed values ignored when grouping by the filter's dimension", S+"rollup.rs",
  '} else if let Some(f) = filter {\n                if !f.allowed[code] {\n                    continue;\n                }\n            }', '}'),
 ("rollup-bucket-split", "time bucket rollup on a day two buckets share", S+"rollup.rs",
  'if a != z || (i > 0 && a != bucket) {\n                return Ok(None);\n            }', 'let _ = (i, z);'),
 ("rollup-gmap-ignored", "rollup users not mapped to dense numbers", S+"rollup.rs",
  'match &self.gmap {\n                Some(m) => f(m[u as usize]),\n                None => f(u as u32),\n            }', 'f(u as u32)'),
 ("rollup-custom-as-visitor", "custom events add visitors", S+"rollup.rs",
  'if typ[x] != TYPE_PAGEVIEW {\n                rb.ev[c] += 1;\n                continue;\n            }', 'if typ[x] != TYPE_PAGEVIEW {\n                rb.ev[c] += 1;\n            }'),
 ("rollup-frag-events", "entry rollup loses custom events", S+"rollup.rs",
  'rb.ev[c] = rb.ev[c].wrapping_add(ft.rows[f + 1] - ft.rows[f] - ft.pv[f]);', ''),
 ("rollup-metric-touch", "group appears though the asked metrics do not see it", S+"rollup.rs",
  'if want_e && t.ev[code] > 0 {', 'if t.ev[code] > 0 {'),
 ("rollup-delta", "user lists decoded without deltas", S+"rollup.rs",
  'u = u.wrapping_add(d);', 'u = d;'),
 ("rollup-counter-swap", "bounces and sessions swapped", S+"rollup.rs",
  'sc.sess[slot] += t.sess[code] as i64;\n                    sc.bounce[slot] += t.bounce[code] as i64;',
  'sc.sess[slot] += t.bounce[code] as i64;\n                    sc.bounce[slot] += t.sess[code] as i64;'),
]

# Stage B: (name, desc, path, old, new), run with the B feature set.
MB = [
 ("b-bucket-stale", "bucket cache only invalidated going backwards: later rows keep an old bucket", S+"scan.rs",
  'if lt < k.blo || lt >= k.bhi {', 'if lt < k.blo {'),
 ("b-pick-arm", "kernel picked for row groups with visitors does not count visitors", S+"scan.rs",
  '(Mode::Row, true, false, false) => block::<$hf, M_ROW, true, false, false>,', '(Mode::Row, true, false, false) => block::<$hf, M_ROW, false, false, false>,'),
 ("b-kernel-range", "time-range check compiled out of partial days", S+"scan.rs",
  'kernel::pick(has_f, mode, want_v, want_s, need.ts && !whole)', 'kernel::pick(has_f, mode, want_v, want_s, need.ts && whole)'),
 ("b-kernel-bounce", "kernel counts every session as a bounce", S+"scan.rs",
  'let fb = S && b.fpv[f] == 1;', 'let fb = S && b.fpv[f] >= 1;'),
 ("b-kernel-chain", "kernel ignores cross-midnight chains", S+"scan.rs",
  'ch = k.chain_id[k.ccur];\n                ci = k.ccur as isize;', 'ch = -1;\n                ci = -1;\n                let _ = &k.chain_id;'),
 ("b-kernel-sel-boundary", "kernel: selected rows of the next fragment counted in this one", S+"scan.rs",
  '(sel[e] as usize) < pz {\n                    e += 1;\n                }\n                pa = sel_cur;\n                pz = e;\n                sel_cur = e;\n                if pa == pz {\n                    continue;\n                }\n            }\n            let fdur',
  '(sel[e] as usize) <= pz {\n                    e += 1;\n                }\n                pa = sel_cur;\n                pz = e;\n                sel_cur = e;\n                if pa == pz {\n                    continue;\n                }\n            }\n            let fdur'),
 ("b-avx2-base", "AVX2 unpack forgets the base", S+"enc.rs",
  'let x = _mm256_add_epi32(_mm256_and_si256(_mm256_srlv_epi32(_mm256_shuffle_epi8(v, shuf), sh), mk), bv);',
  'let x = _mm256_and_si256(_mm256_srlv_epi32(_mm256_shuffle_epi8(v, shuf), sh), mk);\n            let _ = bv;'),
 ("b-avx2-shift", "AVX2 shift table off by one bit", S+"enc.rs",
  't.sh[j] = (bit % 8) as u32;', 't.sh[j] = ((bit + 1) % 8) as u32;'),
 ("b-avx2-lane", "AVX2 upper lane starts at the rounded-up byte", S+"enc.rs",
  'let from = if lane == 1 { (4 * w) / 8 } else { 0 };', 'let from = if lane == 1 { (4 * w + 7) / 8 } else { 0 };'),
 ("b-widths-per", "per-width unpack takes values past the 57 bits a shifted load holds", S+"enc.rs",
  'let per: usize = 57 / W;', 'let per: usize = 64 / W;'),
 ("b-mmap-crc", "mapped sections not checksummed", S+"part.rs",
  'out of bounds", self.path)))?;\n            if crc(rb) != s.crc {', 'out of bounds", self.path)))?;\n            if false {'),
 ("b-mmap-zstd-raw", "mapped zstd sections returned undecompressed", S+"part.rs",
  'if s.flags & SEC_ZSTD == 0 {\n                return Ok(rb);', 'if true {\n                return Ok(rb);'),
]

# Mutants no test can catch, because the program cannot reach the difference.
EQUIVALENT = {
 "rollup-partial-day": "scan_view calls rollup_view only for whole days; the guard inside is a second copy",
 "mark-claims-too-much": "commits are serialized on the WAL thread, so self.synced is always lsn-1 when a batch starts",
 "reader-no-ref": "Rust-only: every View holds an Arc<Part> (open file and all), so the snapshot handle pins nothing extra",
}
# Mutants the compiler is expected to reject (caught by the type system, not by a test).
COMPILER = {
 "no-lock-ondurable": "the tail lives inside the RwLock: without the write guard there is no &mut Inner to publish to",
}


def run(cmd, cwd, env, timeout):
    t0 = time.time()
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, shell=True, capture_output=True, text=True, errors="replace", timeout=timeout)
        out = p.stdout + p.stderr
        ok = p.returncode == 0
    except subprocess.TimeoutExpired:
        ok, out = False, "TIMEOUT"
    if "could not compile" in out or "error[E" in out:
        first = next((l for l in out.splitlines() if l.startswith("error")), "")
        return ok, "COMPILE ERROR: " + first[:200], round(time.time() - t0, 1)
    first = ""
    for l in out.splitlines():
        s = l.strip()
        if s and not s.startswith(("=== ", "--- PASS", "ok ", "PASS", "running ", "test result: ok", "Compiling", "Finished", "Running")):
            if any(k in s for k in ("panicked", "_test.go", "FAILED", "failed", "DATA RACE", "TIMEOUT", "error", "assert")):
                first = s[:220]
                break
    return ok, first, round(time.time() - t0, 1)


def check():
    """Every pattern must match exactly once, or a mutant silently tests nothing."""
    bad = 0
    for name, _, path, old, _new in M + MB:
        n = open(os.path.join(ROOT, path)).read().count(old)
        if n != 1:
            print(name, path, "matches", n)
            bad += 1
    print(len(M), "A mutants,", len(MB), "B mutants,", bad, "stale")
    return bad


def refresh_copy():
    shutil.rmtree(WORK, ignore_errors=True)
    shutil.copytree(ROOT, WORK, ignore=shutil.ignore_patterns("target", ".duckdb", "results", "fuzz", "harness", "*.log"))
    # copytree keeps the old mtimes: cargo would then reuse artifacts of the last mutant built in the
    # shared target dir (it compares source mtimes with the build's). Touch every file.
    now = time.time()
    for d, _, fs in os.walk(WORK):
        for f in fs:
            os.utime(os.path.join(d, f), (now, now))


FIRST = os.environ.get("MUT_FIRST") == "1"


def main():
    if sys.argv[1] == "--check":
        sys.exit(1 if check() else 0)
    out_path = sys.argv[1]
    only = set(sys.argv[2:])
    env = dict(os.environ, CARGO_TARGET_DIR=TARGET, PATH=os.path.expanduser("~/.cargo/bin") + ":" + os.environ["PATH"],
               POWERLOSS_ITERS="120", CRASH_ITERS="20", DIFF_SEEDS="5", TMPDIR=TMP,
               RSTORE=TARGET + "/release/rstore", LD_LIBRARY_PATH=os.path.join(ROOT, ".duckdb"))
    if not os.path.exists(HARNESS):
        subprocess.run(f"cd {ROOT}/harness && . ../scripts/env-oracle.sh && go test -tags=duckdb_use_lib -c -o {HARNESS} .",
                       shell=True, check=True, executable="/bin/bash")
    refresh_copy()

    def mechs(b):
        fc = f"--features {B_CLI}" if b else ""
        fs = f"--features {B_STORE}" if b else ""
        ms = [
            ("unit", f"cargo test -q --release -p hstore {fs} --lib --test logflip --test fuzz --test escape", 400),
            ("powerloss", f"cargo test -q --release -p hstore {fs} --test powerloss", 400),
            ("kill9", f"rm -rf {TMP} && mkdir -p {TMP} && {HARNESS} -test.run TestCrashLoopRust", 400),
            ("diff", f"rm -rf {TMP} && mkdir -p {TMP} && {HARNESS} -test.run TestDifferential3", 400),
        ]
        if FIRST:
            # Cheapest first; stop at the first mechanism that notices (catch rate, not the full matrix).
            ms = [ms[0], ms[3], ms[2], ms[1]]
        return ms, f"cargo build -q --release -p rstore {fc}"

    results = json.load(open(out_path)) if os.path.exists(out_path) else []
    done = {r["name"] for r in results}
    todo = [("baseline", "no mutation", None, None, None, False), ("baseline-b", "no mutation, B features", None, None, None, True)]
    todo += [m + (False,) for m in M] + [m + (True,) for m in MB]
    for name, desc, path, old, new, b in todo:
        if only and name not in only:
            continue
        if name in done:
            continue
        orig = None
        f = os.path.join(WORK, path) if path else None
        if path:
            orig = open(f).read()
            if orig.count(old) != 1:
                results.append({"name": name, "desc": desc, "b": b, "error": "pattern matches %d times" % orig.count(old)})
                print(name, "PATTERN NOT UNIQUE", flush=True)
                continue
            open(f, "w").write(orig.replace(old, new, 1))
        try:
            row = {"name": name, "desc": desc, "b": b, "mech": {}}
            tests, build = mechs(b)
            ok, first, secs = run(build, WORK, env, 900)
            if not ok:
                row["compile"] = {"first": first, "s": secs}
                if name in COMPILER:
                    row["compiler"] = True
                    row["expected_compiler"] = COMPILER[name]
                    print(name, "caught by: compiler", flush=True)
                else:
                    row["invalid"] = True
                    print(name, "INVALID: does not compile:", first, flush=True)
            else:
                if name in COMPILER:
                    row["compiler_expected_but_compiled"] = True
                for mech, cmd, to in tests:
                    ok, first, secs = run(cmd, WORK, env, to)
                    row["mech"][mech] = {"caught": not ok, "first": first, "s": secs}
                    if first.startswith("COMPILE ERROR"):
                        row["invalid"] = True
                    if FIRST and not ok and name not in ("baseline", "baseline-b"):
                        break
                caught = [m for m, v in row["mech"].items() if v["caught"]]
                if name in EQUIVALENT:
                    row["equivalent"] = EQUIVALENT[name]
                print(name, "caught by:", caught or "NOTHING", flush=True)
            results.append(row)
            json.dump(results, open(out_path, "w"), indent=1)
        finally:
            if orig is not None:
                open(f, "w").write(orig)


if __name__ == "__main__":
    main()
