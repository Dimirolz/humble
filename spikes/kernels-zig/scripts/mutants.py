#!/usr/bin/env python3
"""Injects one bug at a time into a copy of src/, rebuilds and runs the differential: does it catch it?"""
import os, shutil, subprocess, sys, json, time
HERE = os.path.dirname(os.path.abspath(__file__)) + "/.."
W = "/tmp/runs/mut"
MUTANTS = [
    ("k4-ignore-dst-span", "kernels.zig", "if (pl.n_spans == 1) {", "if (pl.n_spans >= 1) {"),
    ("k1-ties-desc", "kernels.zig", "return std.mem.order(u8, a.key, b.key) == .lt;", "return std.mem.order(u8, a.key, b.key) == .gt;"),
    ("k2-no-range-on-partial-day", "kernels.zig", "const whole = q.from <= day0 and q.to >= day0 + day_us;", "const whole = q.kind == .k2 or (q.from <= day0 and q.to >= day0 + day_us);"),
    ("k3-country-only", "kernels.zig", "sel = sel[0..refineEq(sel, path, pl.py)];", "sel = sel[0..sel.len];"),
    ("tz-end-of-dst-inclusive", "tz.zig", "if (ysec >= end_sec) return", "if (ysec > end_sec) return"),
    ("index-no-dedup", "store.zig", "if (first or c.hi != phi or c.lo != plo) {", "if (true) {"),
    ("range-end-inclusive", "kernels.zig", "counts[c] += @intFromBool(t == 0 and x >= from and x < to);", "counts[c] += @intFromBool(t == 0 and x >= from and x <= to);"),
    ("k1-partial-no-ts", "kernels.zig", "if (whole) {\n                    for (path, typ) |c, t|", "if (true) {\n                    for (path, typ) |c, t|"),
    ("k4-floor-trunc", "kernels.zig", "hours[@intCast(@divFloor(x + off - lo, hour_us))] += 1;", "hours[@intCast(@divFloor(x + off - lo + 1, hour_us))] += 1;"),
    ("ts-delta-off-by-one", "kernels.zig", "var cur = B.first[f];", "var cur = B.first[f] + 1;"),
    ("k3-typ-ignored", "kernels.zig", "const ok = typ[r] == 0 and", "const ok = typ[r] <= 1 and"),
    ("zone-first-span-only", "kernels.zig", "pl.spans[pl.n_spans] = .{ .end = end, .off = @as(i64, l.off) * 1_000_000 };", "pl.spans[pl.n_spans] = .{ .end = end, .off = @as(i64, zone.lookup(@divFloor(d0, 1_000_000)).off) * 1_000_000 };"),
]
queries, data = sys.argv[1], sys.argv[2]
res = []
for name, f, a, b in MUTANTS:
    shutil.rmtree(W, ignore_errors=True)
    shutil.copytree(HERE, W, ignore=shutil.ignore_patterns("zig-out", ".zig-cache", "results"))
    p = f"{W}/src/{f}"
    s = open(p).read()
    if s.count(a) != 1:
        res.append((name, "PATTERN NOT FOUND")); print(name, "pattern?", flush=True); continue
    open(p, "w").write(s.replace(a, b))
    t0 = time.time()
    bld = subprocess.run(["zig", "build", "-Drelease"], cwd=W, capture_output=True, text=True)
    if bld.returncode:
        res.append((name, "compile error")); print(name, "compile error", bld.stderr[:300], flush=True); continue
    d = subprocess.run([sys.executable, f"{HERE}/scripts/kz.py", "diff", "--data", data, "--queries", queries,
                        "--ref", "goref=/tmp/runs/bin/goref", "--eng", f"mut={W}/zig-out/bin/kz"], capture_output=True, text=True)
    last = (d.stdout.strip().splitlines() or ["?"])[-1]
    verdict = "caught" if d.returncode else "ESCAPED"
    if d.returncode and "differences" not in last:
        verdict = "caught (crash/error)"
    res.append((name, verdict, last[-120:]))
    print(name, verdict, last[-110:], f"build {time.time()-t0:.0f}s", flush=True)
json.dump(res, open(f"{HERE}/results/mutants.json", "w"), indent=1)
print(sum(1 for r in res if r[1].startswith("caught")), "of", len(res), "caught")
