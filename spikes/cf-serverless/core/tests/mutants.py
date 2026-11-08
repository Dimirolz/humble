#!/usr/bin/env python3
"""Mutation check: each mutant is applied to a scratch copy of the spike, built (o3), and run through
  - the Node differential against Go v3 (random 320 with rollups, scan-only; boundary 400 and coverage
    queries with a log tail), via scripts/core-diff.ts and `cforacle compare`;
  - byte identity of every core call against a reference core (dual.ts; v0.1 Zig hbcore.wasm), when given;
  - cargo test.
A mutant is caught when any of them fails.
  HB_DATA=dir HB_ORACLE=cforacle [HB_REF_WASM=zig.wasm] [HB_WORK=dir] python3 mutants.py [name...]
HB_DATA holds ev20k.jsonl (cforacle events -rows 20000), q320.json/exp.json (cforacle queries -n 320
-seed 1; cforacle oracle), qb400.json/expb.json (boundary_queries.py), qc.json/expc.json
(coverage_queries.py)."""
import json, os, shutil, subprocess, sys, time
SPIKE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W = os.environ.get("HB_WORK", "/tmp/hb-mutants")
D = os.environ["HB_DATA"]
ORACLE = os.environ["HB_ORACLE"]
REF = os.environ.get("HB_REF_WASM")
TESTS = os.path.dirname(os.path.abspath(__file__))
os.makedirs(W, exist_ok=True)
M = [
 ("session-gap-ge", "day.rs", "d.ts[r] - d.ts[r - 1] > event::GAP_US", "d.ts[r] - d.ts[r - 1] >= event::GAP_US"),
 ("session-dur-plus1", "day.rs", "d.sess_dur[s] = d.ts[r1 - 1] - d.ts[r0];", "d.sess_dur[s] = d.ts[r1 - 1] - d.ts[r0] + 1;"),
 ("suffix-uses-umin", "rollup.rs", "r.suf[k - 1] = r.suf[k] + umax[k - 1];", "r.suf[k - 1] = r.suf[k] + umin[k - 1];"),
 ("piece-full-or", "query.rs", "full: lo == d0 && hi == d0.wrapping_add(DAY_US)", "full: lo == d0 || hi == d0.wrapping_add(DAY_US)"),
 ("scan-hi-inclusive", "query.rs", "d.ts[r] >= p.hi", "d.ts[r] > p.hi"),
 ("tz-span-end-inclusive", "query.rs", "if ts < s.end {", "if ts <= s.end {"),
 ("week-starts-tuesday", "query.rs", "let mon = -3 * DAY_US;", "let mon = -2 * DAY_US;"),
 ("slot-bucket-split-unchecked", "query.rs", "            if c.bucket(t1) != b {\n                return None;\n            }\n", ""),
 ("scan-bounce-le1", "query.rs", "x.bnc += (d.sess_pv[s] == 1) as i64;\n                        x.dur += d.sess_dur[s];\n                    }\n                } else {\n                    x.ev += 1;\n                }\n            }\n        }\n    }\n    acc.scanned_rows", "x.bnc += (d.sess_pv[s] <= 2) as i64;\n                        x.dur += d.sess_dur[s];\n                    }\n                } else {\n                    x.ev += 1;\n                }\n            }\n        }\n    }\n    acc.scanned_rows"),
 ("scan-visitor-no-dedup", "query.rs", "                    if last_u[g] != u as u32 {\n                        last_u[g] = u as u32;", "                    if true {\n                        last_u[g] = u as u32;"),
 ("table-all-any-filter", "query.rs", "if c.filters.iter().all(|f| matches(f, k))", "if c.filters.iter().any(|f| matches(f, k)) || c.filters.is_empty()"),
 ("unpack-shift", "enc.rs", ">> (bit % 8);", ">> (bit & 3);"),
 ("ingest-internal-referral", "ingest.rs", "if *rh != *strs[dim::HOST] {", "if *rh == *strs[dim::HOST] {"),
 ("ts-delta-base", "day.rs", "let prev = if r == r0 { day0 } else { d.ts[r - 1] };", "let prev = if r == r0 { day0 + 1 } else { d.ts[r - 1] };"),
 ("order-tiebreak-desc", "query.rs", ".then_with(|| x.key.cmp(&y.key))", ".then_with(|| y.key.cmp(&x.key))"),
 ("limit-off-by-one", "query.rs", "rows.truncate(c.limit);", "rows.truncate(c.limit + 1);"),
 ("mask-keeps-bounces", "query.rs", "        m.ses = 0;\n        m.bnc = 0;", "        m.ses = 0;"),
 ("keep-empty-groups", "query.rs", "    acc.by_key.retain(|_, m| *m != Metrics::default());", ""),
 ("merge-ignores-day", "api.rs", "e.site == site && event::day_of(e.ts) == xd.day", "e.site == site"),
 ("in-range-to-exclusive", "api.rs", "day <= event::day_of(c.to - 1)", "day <= event::day_of(c.to)"),
 ("slot-pre-index", "query.rs", "let mut m = if run.s0 == 0 { r.pre[run.s1] } else { r.suf[run.s0] };", "let mut m = if run.s0 == 0 { r.pre[run.s1.saturating_sub(1)] } else { r.suf[run.s0] };"),
 ("entry-is-exit", "day.rs", "                    if d.sess_pv[s] == 0 {\n                        d.sess_entry[s] = c;\n                    }", ""),
 ("per-user-never", "day.rs", "codes[r0 + 1..r1].iter().all(|&c| c == codes[r0])", "false && codes[r0 + 1..r1].iter().all(|&c| c == codes[r0])"),
]
def sh(cmd, **kw):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, **kw)
def run_diff(spike):
    out = []
    for qf, exp, extra in [("q320", "exp", ""), ("q320", "exp", "--no-rollups"), ("qb400", "expb", "--tail 2500 --compact-every 3000"), ("qc", "expc", "--tail 2500 --compact-every 3000")]:
        r = sh(f"cd {spike} && timeout 300 node scripts/core-diff.ts {D}/ev20k.jsonl {D}/{qf}.json {W}/out.json {extra}")
        if r.returncode != 0:
            out.append(f"{qf}{extra}: crash {r.stderr.strip().splitlines()[-1][:120] if r.stderr.strip() else ''}"); continue
        c = sh(f"{ORACLE} compare {D}/{exp}.json {W}/out.json")
        last = c.stdout.strip().splitlines()[-1]
        if c.returncode != 0: out.append(f"{qf}{extra}: {last}")
    if REF:
        r = sh(f"cd {spike} && timeout 300 node {TESTS}/dual.ts {spike} {REF} {spike}/core/hbcore.wasm {D}/ev20k.jsonl {D}/q320.json 0")
        fin = [l for l in r.stdout.splitlines() if l.startswith("final ")]
        if r.returncode != 0 or not fin or '"diff":0}' not in fin[0]: out.append("dual-vs-ref: " + (fin[0] if fin else "crash"))
    r = sh(f"cd {spike}/core && CARGO_TARGET_DIR={W}/target cargo test -q -p hbcore 2>&1 | tail -3")
    if "test result: ok" not in r.stdout or "FAILED" in r.stdout: out.append("cargo-test: fail")
    return out
only = sys.argv[1:]
res = []
for name, f, a, b in [("baseline", None, None, None)] + M:
    if only and name not in only: continue
    spike = f"{W}/spike"
    shutil.rmtree(spike, ignore_errors=True)
    os.makedirs(spike)
    for x in ["src", "scripts", "core"]:  # core/target is skipped; builds share HB_WORK/target
        shutil.copytree(f"{SPIKE}/{x}", f"{spike}/{x}", ignore=shutil.ignore_patterns("target"))
    os.symlink(f"{SPIKE}/node_modules", f"{spike}/node_modules")
    shutil.copy(f"{SPIKE}/package.json", spike)
    sh(f"find {spike}/core -type f -exec touch {{}} +")
    if f:
        p = f"{spike}/core/hbcore/src/{f}"
        s = open(p).read()
        assert s.count(a) == 1, (name, s.count(a))
        open(p, "w").write(s.replace(a, b))
    t0 = time.time()
    r = sh(f"cd {spike}/core && CARGO_TARGET_DIR={W}/target VARIANT=o3 NO_NATIVE=1 ./build.sh")
    if r.returncode != 0:
        res.append((name, "build-fail", r.stderr[-300:])); print(res[-1], flush=True); continue
    fails = run_diff(spike)
    caught = bool(fails)
    res.append((name, "CAUGHT" if caught else "escaped", "; ".join(fails)[:300]))
    print(res[-1], f"{time.time()-t0:.0f}s", flush=True)
json.dump(res, open(f"{W}/result.json", "w"), indent=1)
m = [x for x in res if x[0] != "baseline"]
print("caught", sum(1 for x in m if x[1] == "CAUGHT"), "of", len(m))
