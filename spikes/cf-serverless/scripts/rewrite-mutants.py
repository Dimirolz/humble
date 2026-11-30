#!/usr/bin/env python3
"""Mutation check for the one-off v0.5 rewrite: each mutant edits the rewrite code (TypeScript, or
the Rust core, rebuilt to a scratch hbcore.wasm) in a scratch copy and must make scripts/rewrite-test.ts fail.
  python3 scripts/rewrite-mutants.py WORKDIR OLD.wasm [NAME ...]     (OLD.wasm: the v0.4.1 core, 04fa88d)"""
import os, shutil, subprocess, sys, json, time

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
E, I = "src/core/engine.ts", "core/hbcore/src/ingest.rs"
M = [
    ("no-idempotency-skip", E, "if ((!out.changed && !out.dropped) || o.dry) return out;", "if (o.dry) return out;"),
    ("dry-writes", E, "if ((!out.changed && !out.dropped) || o.dry) return out;", "if (!out.changed && !out.dropped) return out;"),
    ("no-trash", E, "trash: [...(s.body.trash ?? []), ...row.segs.filter((g) => !live.has(g.k)).map((g) => [g.k, nowUs] as [string, number])],", "trash: s.body.trash ?? [],"),
    ("no-work", E, "work: s.body.work.includes(k) || !segs.length ? s.body.work : [...s.body.work, k],", "work: s.body.work,"),
    ("drop-all-days", E, "o.drop && (!o.dropDays || o.dropDays.includes(row.day)) ? o.drop : undefined", "o.drop"),
    ("rollups-kept", E, "const shards = row.segs.filter((g) => !g.rollupOnly);\n      out.segsIn", "const shards = row.segs;\n      out.segsIn"),
    ("path-unchanged", I, "        x.strs[dim::PATH] = &path;\n", "        let _ = &path;\n"),
    ("double-decode", I, "    tidy_path(Cow::Borrowed(path), query, keep)\n}", "    tidy_path(url_decode(path), query, keep)\n}"),
    ("drop-any-value", I, "            if e.strs[d] == v {", "            if !e.strs[d].is_empty() || v.is_empty() {"),
    ("no-keep-params", "src/core/engine.ts", "keep: this.cfg.keepParams ?? []", "keep: []"),
]

def main():
    work = os.path.abspath(sys.argv[1]); old = os.path.abspath(sys.argv[2]); only = sys.argv[3:]
    os.makedirs(work, exist_ok=True)
    res = {}
    for name in ["(none)"] + [m[0] for m in M if not only or m[0] in only]:
        root = os.path.join(work, "src-copy")
        shutil.rmtree(root, ignore_errors=True)
        shutil.copytree(SPIKE, root, ignore=shutil.ignore_patterns("node_modules", ".wrangler", "target", "public", "dashboard-solid"), symlinks=True)
        os.symlink(os.path.join(SPIKE, "node_modules"), os.path.join(root, "node_modules"))
        f = next((m[1] for m in M if m[0] == name), None)
        if f:
            _, f, a, b = next(m for m in M if m[0] == name)
            p = os.path.join(root, f); s = open(p).read()
            assert s.count(a) == 1, (name, s.count(a))
            open(p, "w").write(s.replace(a, b))
        t = time.time()
        log = open(os.path.join(work, name.strip("()") + ".log"), "w")
        wasm = os.path.join(root, "core/hbcore.wasm")
        built = 0
        if f and f.endswith(".rs"):
            built = subprocess.run(["sh", os.path.join(root, "core/build.sh")], env={**os.environ, "NO_NATIVE": "1", "CARGO_TARGET_DIR": os.path.join(work, "target")},
                                   stdout=log, stderr=subprocess.STDOUT).returncode
        r = 1 if built else subprocess.run(["node", os.path.join(root, "scripts/rewrite-test.ts"), "--old", old, "--wasm", wasm], stdout=log, stderr=subprocess.STDOUT).returncode
        caught = r != 0
        res[name] = ("BUILD FAIL" if built else "pass" if name == "(none)" and not caught else "BASELINE FAIL" if name == "(none)" else "caught" if caught else "ESCAPED")
        print(f"{name:24s} {res[name]:8s} {time.time() - t:5.0f}s", flush=True)
    n = [k for k in res if k != "(none)"]
    print(json.dumps({"baseline": res.get("(none)"), "caught": sum(res[k] == "caught" for k in n), "mutants": len(n), "escaped": [k for k in n if res[k] != "caught"]}))

main()
