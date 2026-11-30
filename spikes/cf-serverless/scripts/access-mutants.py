#!/usr/bin/env python3
"""Mutation check for the v0.4.1 access rule: each mutant edits the auth code in a scratch copy of the spike and
must make scripts/access-test.sh fail (an escape = the access matrix would not notice that regression).
  python3 scripts/access-mutants.py WORKDIR [NAME ...]"""
import os, shutil, subprocess, sys, json, time

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
H, D = "src/core/http.ts", "src/adapters/cloudflare/do.ts"
M = [
    ("public-any-path", H, "if (cfg.publicDashboard && PUBLIC_PATHS.has(path)) return null;", "if (cfg.publicDashboard) return null;"),
    ("public-flag-ignored", H, "if (cfg.publicDashboard && PUBLIC_PATHS.has(path)) return null;", "if (PUBLIC_PATHS.has(path)) return null;"),
    ("query-public", H, '"/api/v1/realtime"]);', '"/api/v1/realtime", "/api/query"]);'),
    ("manifest-public", H, '"/api/v1/realtime"]);', '"/api/v1/realtime", "/api/manifest"]);'),
    ("objects-public", H, "if (cfg.publicDashboard && PUBLIC_PATHS.has(path)) return null;", 'if (cfg.publicDashboard && (PUBLIC_PATHS.has(path) || path.startsWith("/api/o/"))) return null;'),
    ("event-any-method", H, '((path === "/api/event" && req.method === "POST")', '(path === "/api/event"'),
    ("post-open", H, 'req.method === "OPTIONS") return null;', 'req.method === "POST") return null;'),
    ("authed-true", H, "  if (!token) return false;\n", "  return true;\n"),
    ("authed-no-length", H, "  if (t.length !== token.length) return false;\n", ""),
    ("authed-short-compare", H, "for (let i = 0; i < t.length; i++) d |=", "for (let i = 0; i < t.length - 1; i++) d |="),
    ("do-no-check", D, "    if (!((PUBLIC_PATHS.has(path) && role && role !== \"owner\") || (raw && role !== \"owner\" && can(role, \"raw\")))) return no;\n", ""),
    ("http-no-check", H, "  const no = denied(req, path, cfg);\n  if (no) return no;\n", ""),
    ("objects-public-cache", H, '"cache-control": "private, max-age=31536000, immutable"', '"cache-control": "public, max-age=31536000, immutable"'),
    ("privatize-noop", H, "  if (!r || OPEN_PATHS.has(path) || PUBLIC_PATHS.has(path)) return r;\n", "  return r;\n"),
    # v0.5: the raw export stays owner-only; read tokens only on the public paths
    ("export-public", H, '"/api/v1/realtime"]);', '"/api/v1/realtime", "/api/v1/export"]);'),
    ("read-any-path", D, '(PUBLIC_PATHS.has(path) && role && role !== "owner")', '(role && role !== "owner")'),
    # v0.5 N4: annotation writes need the owner key or an annotate token; reads need a key unless public
    ("notes-read-tokens-write", "src/adapters/cloudflare/notes.ts", 'if (!read && !can(who?.role, "annotate"))', "if (false)"),
    ("notes-no-key-check", "src/adapters/cloudflare/notes.ts", "if (!who && !(read && cfg.publicDashboard)) return", "if (false) return"),
    # v0.5 agentq: raw files only with the raw scope; the raw scope opens nothing else extra
    ("raw-for-read", D, '(raw && role !== "owner" && can(role, "raw"))', '(raw && !!role)'),
    ("raw-any-path", D, '(raw && role !== "owner" && can(role, "raw"))', '(role !== "owner" && can(role, "raw"))'),
    ("raw-public", D, "  if (no) {\n", "  if (no && !raw) {\n"),
    ("raw-token-is-read", "src/adapters/cloudflare/agent.ts", "{ role: storedScope(r.scope), name", '{ role: "read", name'),
    ("read-token-is-raw", "src/adapters/cloudflare/agent.ts", "{ role: storedScope(r.scope), name", '{ role: "raw", name'),
    # v0.5 merge: the scope model (src/core/scopes.ts)
    ("scope-grants-all", "src/core/scopes.ts", '(!!role && role.split(",").includes(g))', "!!role"),
    ("annotate-token-is-raw", "src/core/scopes.ts", '(!!role && role.split(",").includes(g))', '(!!role && (role.split(",").includes(g) || role === "annotate"))'),
    ("raw-token-annotates", "src/core/scopes.ts", '(!!role && role.split(",").includes(g))', '(!!role && (role.split(",").includes(g) || role === "raw"))'),
    # the one-off rewrite: owner key only
    ("rewrite-public", H, '"/api/v1/realtime"]);', '"/api/v1/realtime", "/api/admin/rewrite"]);'),
    ("rewrite-for-tokens", D, '(PUBLIC_PATHS.has(path) && role && role !== "owner")', '((PUBLIC_PATHS.has(path) || path === "/api/admin/rewrite") && role && role !== "owner")'),
    ("objects-public-cache+privatize-noop", None, None, None),
]

def apply(root, name):
    edits = [m for m in M if m[0] == name]
    if name == "objects-public-cache+privatize-noop":
        edits = [m for m in M if m[0] in ("objects-public-cache", "privatize-noop")]
    for _, f, old, new in edits:
        p = os.path.join(root, f)
        s = open(p).read()
        assert s.count(old) == 1, (name, f, s.count(old))
        open(p, "w").write(s.replace(old, new))

def main():
    work = os.path.abspath(sys.argv[1]); only = sys.argv[2:]
    os.makedirs(work, exist_ok=True)
    res = {}
    for name in ["(none)"] + [m[0] for m in M if not only or m[0] in only]:
        root = os.path.join(work, "src-copy")
        shutil.rmtree(root, ignore_errors=True)
        shutil.copytree(SPIKE, root, ignore=shutil.ignore_patterns("node_modules", ".wrangler", "target", "public"), symlinks=True)
        for nm in ("node_modules", "dashboard-solid/node_modules"):
            os.symlink(os.path.join(SPIKE, nm), os.path.join(root, nm))
        if name != "(none)":
            apply(root, name)
        t = time.time()
        log = os.path.join(work, f"{name.replace('(', '').replace(')', '')}.log")
        r = subprocess.run(["sh", os.path.join(root, "scripts/access-test.sh")], env={**os.environ, "W": os.path.join(work, "w")},
                           stdout=open(log, "w"), stderr=subprocess.STDOUT)
        caught = r.returncode != 0
        res[name] = "pass" if name == "(none)" and not caught else "BASELINE FAIL" if name == "(none)" else "caught" if caught else "ESCAPED"
        print(f"{name:40s} {res[name]:8s} {time.time() - t:5.0f}s", flush=True)
    n = [k for k in res if k != "(none)"]
    print(json.dumps({"baseline": res.get("(none)"), "caught": sum(res[k] == "caught" for k in n), "mutants": len(n), "escaped": [k for k in n if res[k] != "caught"]}))

main()
