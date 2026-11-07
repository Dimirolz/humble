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
 ("tail-not-trimmed", "compacted rows stay in the tail: double count", S+"store.go", 's.watermark, s.gen = w, gen\n\tfor k, md := range s.tail {\n\t\tn := md.countUpTo(w)\n\t\tif n == 0 {\n\t\t\tcontinue\n\t\t}', 's.watermark, s.gen = w, gen\n\tfor k, md := range s.tail {\n\t\tn := md.countUpTo(w)\n\t\tif n >= 0 {\n\t\t\tcontinue\n\t\t}'),
 ("compress-active", "active segment compressed and removed", S+"log.go", 'if s.zst || s.seq >= activeSeq {', 'if s.zst {'),
 ("tomb-not-replayed", "delete forgotten after restart", S+"store.go", 's.applyTombstone(r.tomb)\n\t\t\tchanged = true', 'changed = true'),
 ("gc-ignores-lsn", "log GC also removes events newer than the tombstone", S+"store.go", 'if r.lsn < t.LSN && t.Covers(r.ev.Site, r.ev.TS) {', 'if t.Covers(r.ev.Site, r.ev.TS) {'),
 ("no-frame-crc", "log frame CRC not checked", S+"log.go", 'if crc32.Checksum(p, castagnoli) != crc {\n\t\t\treturn off, nil\n\t\t}', '_ = crc'),
 ("no-lock-ondurable", "tail published without the lock", S+"store.go", 'func (s *Store) onDurable(recs []durableRec, last uint64) {\n\ts.mu.Lock()', 'func (s *Store) onDurable(recs []durableRec, last uint64) {'),
 ("reader-no-ref", "reader does not pin its snapshot", S+"query.go", 'sn := s.snap\n\tsn.refs.Add(1)\n\tdays :=', 'sn := s.snap\n\tdays :='),
 ("gap-off-by-one", "session gap boundary", S+"mem.go", 'ts[r]-ts[r-1] > gapUS', 'ts[r]-ts[r-1] >= gapUS'),
 ('stitch-gap-off-by-one', 'cross-midnight gap boundary', S+'stitch.go', 'b.first[ib]-a.last[ia] <= gapUS', 'b.first[ib]-a.last[ia] < gapUS'),
 ("stitch-entry-not-kept", "empty first fragment loses the entry page", S+"stitch.go", 'if c.pv == 0 {\n\t\t\t\t\t\tc.entry = in(d.Get(int(e.entry[ib])))\n\t\t\t\t\t}', ''),
 ('chain-double-count', 'crossing session counted once per day', S+'scan.go', 'ch, ci = chainID[ccur], ccur', 'ch, ci = -1, -1\n\t\t\t\t_ = chainID'),
 ("merge-tie", "equal timestamps reordered by the tail merge", S+"mem.go", 'bTS[i] <= m.ts[order[j]]', 'bTS[i] < m.ts[order[j]]'),
 ("exit-from-first", "exit page of a fragment is its first page", S+"mem.go", 't.exit[f] = path[r]', 'if t.pv[f] == 0 {\n\t\t\t\tt.exit[f] = path[r]\n\t\t\t}'),
 ('dst-first-offset', "bucket uses the day's first offset across a DST change", S+'scan.go', 'if !singleZone {', 'if false {'),
 ('bucket-utc', 'buckets in UTC instead of local time', S+'scan.go', 'slot = int((floorLocal(t+off, c.unit) - keyMin) / c.unit)', 'off = 0\n\t\t\t\t\tslot = int((floorLocal(t+off, c.unit) - keyMin) / c.unit)'),
 ("week-start", "weeks start on Sunday", S+"query.go", 'const mon = -3 * dayUS', 'const mon = -4 * dayUS'),
 ("contains-as-prefix", "contains behaves as prefix", S+"query.go", 'return strings.Contains(s, values[0]), nil', 'return strings.HasPrefix(s, values[0]), nil'),
 ('union-no-dedupe', 'visitors not deduplicated across days', S+'scan.go', 'n += int64((^x & m) >> (g & 63))', 'n++'),
 ('funnel-chain-reset', 'funnel state lost across midnight', S+'analysis.go', 'tr.next = append(tr.next, uint8(run(f, ccur, in)))', 'tr.next = append(tr.next, uint8(max(in, run(f, ccur, 0))))'),
 ('retention-utc-week', 'retention weeks in UTC', S+'analysis.go', 'w := (floorLocal(b.ts[r]+off, weekUS) - firstWeek) / weekUS', '_ = off\n\t\t\t\tw := (floorLocal(b.ts[r], weekUS) - firstWeek) / weekUS'),
 # ---- v3 ----
 ("no-part-crc-v3", "v3 section CRC not checked", S+"part3.go", 'if crc32.Checksum(raw, castagnoli) != s.crc {', 'if false {'),
 ("rebuild-ignores-tomb-v3", "rebuild resurrects deleted events", S+"rebuild.go", 'rt.tombs = append(rt.tombs, r.tomb)', '_ = r.tomb'),
 ("rebuild-tomb-ignores-lsn", "rebuild also drops events newer than the tombstone", S+"rebuild.go", 'if lsn < t.LSN && t.Covers(d.key.site, ts) {', 'if t.Covers(d.key.site, ts) {'),
 ("spill-order", "spilled frames replayed after the buffered ones: LSN order lost", S+"rebuild.go", 'for _, chunk := range [2][]byte{head, d.buf} {', 'for _, chunk := range [2][]byte{d.buf, head} {'),
 ("spill-keeps-buffer", "spilled buffer not dropped: events twice", S+"rebuild.go", 'rt.used -= len(d.buf)\n\t\td.buf = nil', 'rt.used -= len(d.buf)'),
 ("spill-overwrites", "second spill of a day truncates the first", S+"rebuild.go", 'f, err = rt.fs.OpenAppend(d.path)', 'f, err = rt.fs.Create(d.path)'),
 ("spill-size-unchecked", "short spill file not noticed", S+"rebuild.go", 'if int64(len(head)) != d.spilled {', 'if false {'),
 ("tmp-not-cleared", "spill files of an interrupted rebuild stay forever", S+"store.go", 's.snap = s.newSnapshot(parts)\n\ts.clearTmp()', 's.snap = s.newSnapshot(parts)'),
 ("mark-claims-too-much", "mark claims the batch it is in as durable", S+"log.go", 'payload = appendMark(payload[:0], lsn, w.synced)', 'payload = appendMark(payload[:0], lsn, lsn-1)'),
 ("no-mark-proof", "mid-segment flip treated as a torn tail", S+"log.go", 'if proof {\n\t\t\t\treturn nil', 'if _ = proof; false {\n\t\t\t\treturn nil'),
 ("no-close-mark", "clean shutdown leaves the final batch unprotected", S+"log.go", 'if w.err() == nil && w.marked < w.synced {', 'if false {'),
 ("refuse-after-mutating", "watermark refusal comes after the truncate", S+"log.go", 'if maxl < after {\n\t\t\t\treturn nil, fmt.Errorf("%w: segment %s: bad frame at offset %d, below the manifest watermark %d", ErrCorrupt, s.name, n+segHeaderSize, after)\n\t\t\t}', ''),
 ("scrub-ignores-crc", "scrub accepts a damaged compressed segment", S+"log.go", 'if crc != binary.LittleEndian.Uint32(tr[12:]) {', 'if false {'),
 ("gc-no-trailer", "log GC rewrites a segment with no trailer checksum", S+"log.go", 'raw = appendSegTrailer(enc.EncodeAll(raw, nil))', 'raw = enc.EncodeAll(raw, nil)'),
 ("unpack-base", "multi-value unpack forgets the base", S+"enc.go", 'o[k] = uint32(v&mask) + base', 'o[k] = uint32(v & mask)'),
 ("unpack-advance", "multi-value unpack advances one value short", S+"enc.go", 'i += per\n\t\tbit += per * w', 'i += per\n\t\tbit += (per - 1) * w'),
 ("sparse-base", "sparse decode forgets the base", S+"enc.go", 'x := uint32((v>>(uint(bit)&7))&mask) + uint32(base)', 'x := uint32((v >> (uint(bit) & 7)) & mask)'),
 ("sparse-no-validate", "sparse decode returns no maximum, bad codes reach a table", S+"enc.go", 'm = max(m, x)', '_ = x'),
 ("sparse-remap-all", "prop group remaps rows that were not decoded", S+"scan.go", 'if hasF {\n\t\t\t\t\t// Only the selected rows are decoded, the others hold anything.', 'if false {\n\t\t\t\t\t// Only the selected rows are decoded, the others hold anything.'),
 ("select-keeps-all", "filter selection keeps every row", S+"scan.go", 'n += int(table[c])\n\t}\n\treturn n\n}\n\n// refineRows', 'n += 1\n\t\t_ = c\n\t}\n\treturn n\n}\n\n// refineRows'),
 ("refine-noop", "second filter ignored", S+"scan.go", 'n += int(table[codes[r]])', 'n++\n\t\t_ = codes'),
 ("sel-frag-boundary", "selected rows of the next fragment counted in this one", S+"scan.go", 'for e < len(sel) && sel[e] < uint32(pz) {', 'for e < len(sel) && sel[e] <= uint32(pz) {'),
 ("block-first-frag", "fragment numbers restart in every block: chains land on wrong sessions", S+"part3.go", 'firstRow: rsum, firstFrag: fsum}', 'firstRow: rsum, firstFrag: 0}'),
 ("dense-index-collapse", "two users share a dense number", S+"index.go", 'n++\n', '_ = n\n'),
 ("rollup-edge-in-counters", "edge fragments folded into session counters: chains double count", S+"rollup.go", 'if edge >= 0 {\n\t\t\t\t\t\trb.edges', 'if false {\n\t\t\t\t\t\trb.edges'),
 ("rollup-chain-ignored", "rollup counts a chained edge fragment as its own session", S+"rollup.go", 'if ci >= 0 {\n\t\t\tchainPairs = append(chainPairs, uint64(slot)<<32|uint64(chain.chain[ci]))\n\t\t\treturn\n\t\t}', '_ = ci'),
 ("rollup-entry-no-override", "rollup ignores the chain's entry page", S+"rollup.go", 'slot = int(group.ovr[ci])', 'slot = int(edges.entry[e])'),
 ("rollup-partial-day", "rollup answers a day the range only partly covers", S+"rollup.go", 'if q.From > dayStart || q.To < dayStart+dayUS {\n\t\treturn nil, false, nil\n\t}', ''),
 ("rollup-cross-filter", "filter on another dimension ignored", S+"rollup.go", '|| (filter != nil && filter.dim != group.dim)', ''),
 ("rollup-many-values", "single group over several filter values double counts", S+"rollup.go", 'if only >= 0 {\n\t\t\t\t\t\treturn nil, false, nil\n\t\t\t\t\t}\n', ''),
 ("rollup-filter-unapplied", "allowed values ignored when grouping by the filter's dimension", S+"rollup.go", '} else if filter != nil && !filter.allowed[code] {\n\t\t\tcontinue\n\t\t}', '}'),
 ("rollup-bucket-split", "time bucket rollup on a day two buckets share", S+"rollup.go", 'if a != z || (i > 0 && a != bucket) {\n\t\t\t\treturn nil, false, nil\n\t\t\t}', '_ = i\n\t\t\t_ = z'),
 ("rollup-gmap-ignored", "rollup users not mapped to dense numbers", S+"rollup.go", 'if l.gmap != nil {\n\t\t\tfn(l.gmap[u])\n\t\t} else {\n\t\t\tfn(uint32(u))\n\t\t}', 'fn(uint32(u))'),
 ("rollup-custom-as-visitor", "custom events add visitors", S+"rollup.go", 'if typ[x] != TypePageview {\n\t\t\t\t\trb.ev[c]++\n\t\t\t\t\tcontinue\n\t\t\t\t}', 'if typ[x] != TypePageview {\n\t\t\t\t\trb.ev[c]++\n\t\t\t\t}'),
 ("rollup-frag-events", "entry rollup loses custom events", S+"rollup.go", 'rb.ev[c] += ft.rows[f+1] - ft.rows[f] - ft.pv[f]', ''),
 ("rollup-metric-touch", "group appears though the asked metrics do not see it", S+"rollup.go", 'if wantE && t.ev[code] > 0 {', 'if t.ev[code] > 0 {'),
 ("rollup-delta", "user lists decoded without deltas", S+"rollup.go", 'u += d\n', 'u = d\n'),
 ("rollup-counter-swap", "bounces and sessions swapped", S+"rollup.go", 'sess[slot] += int64(t.sess[code])\n\t\t\t\tbounce[slot] += int64(t.bounce[code])', 'sess[slot] += int64(t.bounce[code])\n\t\t\t\tbounce[slot] += int64(t.sess[code])'),
]

# Mutants no test can catch, because the program cannot reach the difference.
EQUIVALENT = {
 "rollup-partial-day": "scanView calls rollupView only for whole days; the guard inside is a second copy",
 "mark-claims-too-much": "commits are serialized, so w.synced is always lsn-1 when a batch starts",
}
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

def check():
    """Every pattern must match exactly once, or a mutant silently tests nothing."""
    bad = 0
    for name, _, path, old, _new in M:
        n = open(os.path.join(ROOT, path)).read().count(old)
        if n != 1:
            print(name, path, "matches", n)
            bad += 1
    print(len(M), "mutants,", bad, "stale")
    return bad

def main():
    if sys.argv[1] == "--check":
        sys.exit(1 if check() else 0)
    out_path = sys.argv[1]
    work = sys.argv[2] if len(sys.argv) > 2 else "/tmp/runs/mut"
    only = set(sys.argv[3:])
    duck = os.path.join(ROOT, ".duckdb")
    base = dict(os.environ, RACE_SECONDS="3", POWERLOSS_ITERS="120", CRASH_ITERS="20", DIFF_SEEDS="5", CGO_ENABLED="0")
    oenv = dict(base, CGO_ENABLED="1", CGO_LDFLAGS=f"-lduckdb -L{duck} -Wl,-rpath,{duck}", LD_LIBRARY_PATH=duck, GOFLAGS="-tags=duckdb_use_lib")
    renv = dict(base, CGO_ENABLED="1")
    mechs = [
      ("unit",      "go test ./store -run 'Test(Sessions|Cross|Funnel|Delete|Derived|Ties|Corrupt|LogCorr|LogGolden|Part|Old|BitFlip|TornTail|Scrub|Unpack|Rebuild|PropGroup|SparseDecode|LogGC|HourBuckets)'", base),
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
        if name in EQUIVALENT:
            row["equivalent"] = EQUIVALENT[name]
        print(name, "caught by:", caught or "NOTHING", flush=True)
        results.append(row)
        json.dump(results, open(out_path, "w"), indent=1)
        shutil.rmtree(d, ignore_errors=True)
if __name__ == "__main__":
    main()
