#!/usr/bin/env python3
"""Mutation check for the DO log mode: each mutant edits the DO adapter (TypeScript, no core rebuild) in a
scratch copy of the spike and runs the DO differential matrix (scripts/do-matrix.sh: both variants, rollups
and scan paths, log tail, compaction crashes, idle restarts, lossy faults with the counting invariant).
A mutant is caught when the matrix fails (a diff, a crash, or acked != counted).
  D=dir O=cforacle [HB_WORK=dir] python3 scripts/do-mutants.py [name...]"""
import os, shutil, subprocess, sys, time
SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
W = os.environ.get("HB_WORK", "/tmp/hb-do-mutants")
S = "src/adapters/do/storage.ts"
L = "src/adapters/do/sitelog.ts"
M = [
 ("wal-trim-off-by-one", S, 'this.q("DELETE FROM wal WHERE first + n - 1 <= ?", u);', 'this.q("DELETE FROM wal WHERE first + n - 1 <= ?", u + 1);'),
 ("wal-trim-keeps-open-row", S, "    if (h.row && h.lastId <= u) {", "    if (false) {"),
 ("ids-restart-after-trim", S, "const lastId = Math.max(r.length ? r[0].first + r[0].n - 1 : 0, logPos);", "const lastId = r.length ? r[0].first + r[0].n - 1 : 0;"),
 ("wal-rows-from-pos-inclusive", S, 'FROM wal WHERE first + n - 1 > ? ORDER BY id"', 'FROM wal WHERE first > ? ORDER BY id"'),
 ("read-log-skips-boundary", S, "        if (rec.id! <= s) continue;", "        if (rec.id! <= s + 1) continue;"),
 ("snapshot-ignores-logpos", S, "const s = Math.max((state?.body.logPos as number) ?? 0, afterId);", "const s = afterId;"),
 ("flush-drops-last-record", S, "    const data = encodeRecs(recs);\n    this.hit(\"flush-before\");", "    const data = encodeRecs(recs.length > 1 ? recs.slice(0, -1) : recs);\n    this.hit(\"flush-before\");"),
 ("flush-row-overflow-unchecked", S, "h.rowN + recs.length <= this.o.walRowEvents && ", ""),
 ("decode-day-wrong", S, "    const day = dv.getInt32(o + 4, true);", "    const day = dv.getInt32(o + 4, true) + (n % 7 === 0 ? 1 : 0);"),
 ("commit-no-version-check", S, "      if ((cur[0]?.version ?? 0) !== expected) return false;\n", ""),
 ("chunk-offset-0-based", S, "p - idx * C + 1, e - p, key, idx);", "p - idx * C, e - p, key, idx);"),
 ("chunk-split-off-by-one", S, "bytes.subarray(i, i + C));", "bytes.subarray(i, i + C - (i + C < bytes.length ? 1 : 0)));"),
 ("ack-before-durable", L, "    try {\n      await s.durable;\n    } catch (e) {\n      this.acct.lost++;\n      throw e;\n    }\n    this.acct.acked++;", "    this.acct.acked++;\n    s.durable.catch(() => {});"),
 ("batch-flush-misses-new-records", L, "    this.pending = null;\n    try {\n      this.flush(p.recs, p.at);", "    this.pending = null;\n    try {\n      this.flush(p.recs.slice(0, Math.max(1, p.recs.length - 1)), p.at);"),
 ("alarm-not-rescheduled-on-pending", L, "    if (pending >= this.cfg.partEvents) c.push(now);\n    else if (pending > 0) c.push(Math.max(now, s.lastPartUs / 1000 + this.cfg.partAgeUs / 1000));", "    if (pending >= this.cfg.partEvents) c.push(now);"),
 ("no-midnight-close", L, "    if (s.work.length) c.push((Math.floor(now / 86_400_000) + 1) * 86_400_000 + 61_000); // close days after UTC midnight\n", ""),
]
def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)
only = sys.argv[1:]
res = []
for name, f, a, b in [("baseline", None, None, None)] + M:
    if only and name not in only: continue
    sp = f"{W}/spike"
    shutil.rmtree(sp, ignore_errors=True)
    os.makedirs(f"{sp}/core")
    for x in ["src", "scripts"]:
        shutil.copytree(f"{SPIKE}/{x}", f"{sp}/{x}")
    shutil.copy(f"{SPIKE}/core/hbcore.wasm", f"{sp}/core/")
    os.symlink(f"{SPIKE}/node_modules", f"{sp}/node_modules")
    shutil.copy(f"{SPIKE}/package.json", sp)
    if f:
        p = f"{sp}/{f}"
        s = open(p).read()
        assert s.count(a) == 1, (name, s.count(a))
        open(p, "w").write(s.replace(a, b))
    t0 = time.time()
    r = sh(f"cd {sp} && TMPDIR={W} FAILFAST={1 if f else ''} timeout 1800 sh scripts/do-matrix.sh")
    fails = [l for l in r.stdout.splitlines() if l.startswith("CRASH") or ('"diffs":0' not in l and "->" in l and "--restart " not in l and "--flush-crash" not in l)]
    caught = r.returncode != 0
    res.append((name, "CAUGHT" if caught else "escaped", (fails[0] if fails else r.stdout.strip().splitlines()[-1] if r.stdout.strip() else r.stderr[-200:])[:240], round(time.time() - t0)))
    print(res[-1], flush=True)
mut = [x for x in res if x[0] != "baseline"]
print(f"caught {sum(x[1] == 'CAUGHT' for x in mut)}/{len(mut)}; baseline {'OK' if all(x[1] == 'escaped' for x in res if x[0] == 'baseline') else 'FAIL'}")
