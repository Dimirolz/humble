#!/usr/bin/env python3
"""Mutation test of the test harness: inject one realistic bug at a time and record which
mechanism notices. A harness that has never been seen to fail proves nothing. Usage:
  scripts/mutation.py OUT.json [workdir] [mutation-name ...]"""
import json, os, shutil, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = "store/"
M = [
 ("wal-no-fsync", "acked without fsync", S+"log.go", 'failpoint("wal-before-fsync")\n\tif err := w.active.Sync(); err != nil {\n\t\treturn err\n\t}', 'failpoint("wal-before-fsync")'),
 ("atomic-no-file-fsync", "manifest/segments renamed before their data is durable", S+"fs.go", 'if err := f.Sync(); err != nil {\n\t\tf.Close()\n\t\treturn err\n\t}\n\tif err := f.Close(); err != nil {\n\t\treturn err\n\t}\n\tfailpoint(fp + "-before-rename")', 'if err := f.Close(); err != nil {\n\t\treturn err\n\t}\n\tfailpoint(fp + "-before-rename")'),
 ("atomic-no-dirsync", "rename not made durable", S+"fs.go", 'return fs.SyncDir(filepath.Dir(path))', '_ = filepath.Dir(path)\n\treturn nil'),
 ("part-no-fsync", "part renamed before its data is durable", S+"store.go", 'failpoint("part-before-fsync")\n\tif err := f.Sync(); err != nil {\n\t\tf.Close()\n\t\treturn nil, manifestPart{}, err\n\t}', 'failpoint("part-before-fsync")'),
 ("parts-no-dirsync", "part names not durable before the manifest", S+"store.go", 'if err := s.fs.SyncDir(d); err != nil {\n\t\t\tcloseAll()\n\t\t\treturn nil, err\n\t\t}', '_ = d'),
 ("seg-no-dirsync", "new log segment name not durable", S+"log.go", 'if err := w.fs.SyncDir(w.dir); err != nil {\n\t\tf.Close()\n\t\treturn err\n\t}', ''),
 ("no-torn-truncate", "recovery appends after a torn tail", S+"log.go", 'if err := f.Truncate(int64(segHeaderSize + n)); err != nil {\n\t\t\t\tf.Close()\n\t\t\t\treturn nil, err\n\t\t\t}', ''),
 ("watermark-off-by-one", "compaction cut off by one LSN", S+"mem.go", 'return m.lsn[i] > w', 'return m.lsn[i] >= w'),
 ("tail-not-trimmed", "compacted rows stay in the tail: double count", S+"store.go", 'n := md.countUpTo(w)\n\t\tif n == 0 {\n\t\t\tcontinue\n\t\t}\n\t\ts.tailRows -= n', 'n := md.countUpTo(w)\n\t\tif n >= 0 {\n\t\t\tcontinue\n\t\t}\n\t\ts.tailRows -= n'),
 ("compress-active", "active segment compressed and removed", S+"log.go", 'if s.zst || s.seq >= activeSeq {', 'if s.zst {'),
 ("tomb-not-replayed", "delete forgotten after restart", S+"store.go", 's.applyTombstone(r.tomb)\n\t\t\tchanged = true', 'changed = true'),
 ("gc-ignores-lsn", "log GC also removes events newer than the tombstone", S+"store.go", 'if r.lsn < t.LSN && t.Covers(r.ev.Site, r.ev.TS) {', 'if t.Covers(r.ev.Site, r.ev.TS) {'),
 ("rebuild-ignores-tomb", "rebuild resurrects deleted events", S+"store.go", 'for k, m := range days {\n\t\t\t\tif r.tomb.Site', 'for k, m := range map[siteDay]*memDay{} {\n\t\t\t\tif r.tomb.Site'),
 ("no-frame-crc", "log frame CRC not checked", S+"log.go", 'if crc32.Checksum(p, castagnoli) != crc {\n\t\t\treturn off, nil\n\t\t}', '_ = crc'),
 ("no-part-crc", "part section CRC not checked", S+"part.go", 'if crc32.Checksum(buf, castagnoli) != si.crc {', 'if false {'),
 ("no-lock-ondurable", "tail published without the lock", S+"store.go", 'func (s *Store) onDurable(recs []durableRec, last uint64) {\n\ts.mu.Lock()', 'func (s *Store) onDurable(recs []durableRec, last uint64) {'),
 ("reader-no-ref", "reader does not pin its snapshot", S+"query.go", 'sn := s.snap\n\tsn.refs.Add(1)\n\tdays :=', 'sn := s.snap\n\tdays :='),
 ("gap-off-by-one", "session gap boundary", S+"mem.go", 'ts[r]-ts[r-1] > gapUS', 'ts[r]-ts[r-1] >= gapUS'),
 ("stitch-gap-off-by-one", "cross-midnight gap boundary", S+"stitch.go", 'b.first[ib]-a.last[la] <= gapUS', 'b.first[ib]-a.last[la] < gapUS'),
 ("stitch-entry-not-kept", "empty first fragment loses the entry page", S+"stitch.go", 'if c.pv == 0 {\n\t\t\t\t\tc.entry = b.d[b.t.entry[fb]]\n\t\t\t\t}', ''),
 ("chain-double-count", "crossing session counted once per day", S+"query.go", 'if chainOf != nil && chainOf[f] >= 0 {', 'if false {'),
 ("merge-tie", "equal timestamps reordered by the tail merge", S+"mem.go", 'bTS[i] <= m.ts[order[j]]', 'bTS[i] < m.ts[order[j]]'),
 ("exit-from-first", "exit page of a fragment is its first page", S+"mem.go", 't.exit[f] = path[r]', 'if t.pv[f] == 0 {\n\t\t\t\tt.exit[f] = path[r]\n\t\t\t}'),
 ("dst-first-offset", "bucket uses the day's first offset across a DST change", S+"query.go", 'if !singleZone {', 'if false {'),
 ("bucket-utc", "buckets in UTC instead of local time", S+"query.go", 'slot = int((floorLocal(t+off, c.unit) - keyMin) / c.unit)', 'off = 0\n\t\t\t\tslot = int((floorLocal(t+off, c.unit) - keyMin) / c.unit)'),
 ("week-start", "weeks start on Sunday", S+"query.go", 'const mon = -3 * dayUS', 'const mon = -4 * dayUS'),
 ("contains-as-prefix", "contains behaves as prefix", S+"query.go", 'return strings.Contains(s, values[0]), nil', 'return strings.HasPrefix(s, values[0]), nil'),
 ("union-no-dedupe", "visitors not deduplicated across days", S+"query.go", 'g.r.Visitors = int64(len(unionUUIDs(g.users)))', 'for _, l := range g.users {\n\t\t\tg.r.Visitors += int64(len(l))\n\t\t}'),
 ("funnel-chain-reset", "funnel state lost across midnight", S+"analysis.go", 'stages[id] = compiledSteps[i].run(q, int(f), stages[id])', 'stages[id] = max(stages[id], compiledSteps[i].run(q, int(f), 0))'),
 ("retention-utc-week", "retention weeks in UTC", S+"analysis.go", 'w := (floorLocal(ts[r]+off, weekUS) - firstWeek) / weekUS', '_ = off\n\t\t\t\tw := (floorLocal(ts[r], weekUS) - firstWeek) / weekUS'),
]

ORACLE_ENV = None
def run(cmd, cwd, env, timeout=240):
    t0 = time.time()
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, shell=True, capture_output=True, text=True, timeout=timeout)
        out = p.stdout + p.stderr
        ok = p.returncode == 0
    except subprocess.TimeoutExpired as e:
        ok, out = False, "TIMEOUT"
    if "[build failed]" in out or "[setup failed]" in out or "imported and not used" in out:
        # A mutant that does not compile proves nothing about the harness.
        return ok, "COMPILE ERROR: " + out[:200], round(time.time() - t0, 1)
    first = ""
    for l in out.splitlines():
        s = l.strip()
        if s and not s.startswith(("=== ", "--- ", "ok ", "FAIL", "PASS", "exit status", "#")):
            if any(k in s for k in ("_test.go", "panic", "DATA RACE", "TIMEOUT", "error", "undefined")):
                first = s[:220]; break
    return ok, first, round(time.time() - t0, 1)

def main():
    out_path = sys.argv[1]
    work = sys.argv[2] if len(sys.argv) > 2 else "/tmp/runs/mut"
    only = set(sys.argv[3:])
    duck = os.path.join(ROOT, ".duckdb")
    base = dict(os.environ, RACE_SECONDS="3", POWERLOSS_ITERS="120", CRASH_ITERS="20", DIFF_SEEDS="5", CGO_ENABLED="0")
    oenv = dict(base, CGO_ENABLED="1", CGO_LDFLAGS=f"-lduckdb -L{duck} -Wl,-rpath,{duck}", LD_LIBRARY_PATH=duck, GOFLAGS="-tags=duckdb_use_lib")
    renv = dict(base, CGO_ENABLED="1")
    mechs = [
      ("unit",      "go test ./store -run 'Test(Sessions|Cross|Funnel|Delete|Derived|Ties|Corrupt|LogCorr|LogGolden|Part|Old)'", base),
      ("powerloss", "go test ./store -run 'PowerLoss|IOErrors'", base),
      ("kill9",     "go test ./crashtest", base),
      ("race",      "go test -race ./store -run TestConcurrent", renv),
      ("diff",      "cd oracle && go test -run TestDifferential .", oenv),
    ]
    results = []
    if os.path.exists(out_path):
        results = json.load(open(out_path))
    done = {r["name"] for r in results}
    for name, desc, path, old, new in [("baseline","no mutation",None,None,None)] + M:
        if only and name not in only: continue
        if name in done: continue
        d = os.path.join(work, name)
        shutil.rmtree(d, ignore_errors=True)
        shutil.copytree(ROOT, d, ignore=shutil.ignore_patterns("bin", "data", ".duckdb", "results", "fuzz"))
        if path:
            f = os.path.join(d, path)
            s = open(f).read()
            if old not in s:
                results.append({"name": name, "desc": desc, "error": "pattern not found"})
                print(name, "PATTERN NOT FOUND", flush=True)
                continue
            open(f, "w").write(s.replace(old, new, 1))
            subprocess.run(["gofmt", "-w", f])
        row = {"name": name, "desc": desc, "mech": {}}
        for mech, cmd, env in mechs:
            ok, first, secs = run(cmd, d, env)
            row["mech"][mech] = {"caught": not ok, "first": first, "s": secs}
        caught = [m for m, v in row["mech"].items() if v["caught"]]
        if any(v["first"].startswith("COMPILE ERROR") for v in row["mech"].values()):
            row["invalid"] = True
            print(name, "INVALID: mutant does not compile", flush=True)
        print(name, "caught by:", caught or "NOTHING", flush=True)
        results.append(row)
        json.dump(results, open(out_path, "w"), indent=1)
        shutil.rmtree(d, ignore_errors=True)
main()
