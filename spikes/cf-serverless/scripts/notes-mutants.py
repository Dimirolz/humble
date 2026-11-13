#!/usr/bin/env python3
# Mutation check of annotations (v0.5 N4): each mutant is applied to a frozen copy of the spike, a
# test-mode wrangler dev (PUBLIC_DASHBOARD=true) is started on it, and scripts/notes-test.mjs must fail. Baseline first.
#   python3 -I scripts/notes-mutants.py WORKDIR [PORT]
import json, os, shutil, signal, subprocess, sys, time, urllib.request

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
work = sys.argv[1]; port = int(sys.argv[2]) if len(sys.argv) > 2 else 8813
M = [
  ("src/core/notes.ts", 'if (p.visibility === "public" && !w.owner) return', "if (false) return", "an annotate token publishes"),
  ("src/core/notes.ts", "if (n && !w.owner && n.token_id !== w.tokenId) return", "if (false) return", "a token edits any note"),
  ("src/core/notes.ts", 'if (u.protocol !== "https:" && u.protocol !== "http:") throw', "if (false) throw", "javascript: urls stored"),
  ("src/core/notes.ts", "if ([...t].length > NOTE_TEXT_MAX) throw", "if (false) throw", "no text limit"),
  ("src/core/notes.ts", 'const t = v.replace(/\\s+/g, " ").trim();', "const t = v;", "text not normalized"),
  ("src/core/notes.ts", "if (extra.length) throw", "if (false) throw", "unknown fields accepted"),
  ("src/core/notes.ts", 'return { date: date(o.date, today), time: time(o.time), text: text(o.text), url: url(o.url), visibility: vis(o.visibility, "private") };', 'return { date: date(o.date, today), time: time(o.time), text: text(o.text), url: url(o.url), visibility: vis(o.visibility, "public") };', "notes public by default"),
  ("src/core/notes.ts", 'if (!canWrite) throw', "if (false) throw", "MCP read token annotates"),
  ("src/adapters/do/notes.ts", " AND visibility = 'public'", "", "the public sees private notes"),
  ("src/adapters/do/notes.ts", "if (dup) return", "if (false) return", "duplicates added"),
  ("src/adapters/do/notes.ts", "if ((c.d ?? 0) >= NOTES_PER_DAY) throw", "if (false) throw", "no per-day cap"),
  ("src/adapters/do/notes.ts", "    this.#bump();\n    return out(u);", "    return out(u);", "an edit keeps the etag"),
  ("src/adapters/do/sitelog.ts", '(aud === "public" ? "p" : "")', '""', "public and key copies share an etag"),
  ("src/adapters/do/sitelog.ts", "annotations: this.notes.list(ov.range.from, ov.range.to, aud)", 'annotations: this.notes.list("2000-01-01", "2099-12-31", aud)', "notes outside the period sent"),
  ("src/adapters/cloudflare/notes.ts", 'if (!read && who?.role !== "owner" && who?.role !== "annotate")', "if (false)", "read tokens write"),
  ("src/adapters/cloudflare/notes.ts", '"key" : "public");\n      return json({ site, tz', '"key" : "key");\n      return json({ site, tz', "public list shows all"),
  ("src/adapters/cloudflare/notes.ts", 'owner: false, tokenId: who.id }', 'owner: true, tokenId: who.id }', "tokens get owner rights"),
  ("src/adapters/cloudflare/notes.ts", 'site.startsWith("~") || ', "", "~install takes notes"),
  ("src/adapters/cloudflare/agent.ts", 'role: r.scope === "annotate" ? "annotate" : "read"', 'role: "annotate"', "every token may annotate"),
  ("src/adapters/cloudflare/agent.ts", 'author: who.role === "owner" ? "agent" : who.name', 'author: "agent"', "agent notes lose the token's name"),
  ("src/adapters/cloudflare/do.ts", 'role ? "key" : "public"', '"key"', "public overview shows private notes"),
  ("src/adapters/cloudflare/do.ts", 'role === "owner" ? { can_publish: true } : {}', '{ can_publish: true }', "annotate tokens offered publish"),
]

def copy(dst):
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(SPIKE, dst, ignore=shutil.ignore_patterns("node_modules", ".wrangler", "target", "public", "runtime", "*.tgz", ".solid-dist", "shots"))
    for n in ("node_modules", "dashboard-solid/node_modules"): os.symlink(os.path.join(SPIKE, n), os.path.join(dst, n))
    os.makedirs(os.path.join(dst, "public/_a")); open(os.path.join(dst, "public/_a/index.html"), "w").write("x")

def run(label, mut):
    d = os.path.join(work, "spike"); copy(d)
    if mut:
        f, a, b, _ = mut
        p = os.path.join(d, f); s = open(p).read()
        if s.count(a) != 1: return {"mutant": label, "error": "pattern not found once"}
        open(p, "w").write(s.replace(a, b))
    st = os.path.join(work, "state"); shutil.rmtree(st, ignore_errors=True)
    log = open(os.path.join(work, "dev.log"), "w")
    dev = subprocess.Popen(["npx", "wrangler", "dev", "-c", "wrangler.do.jsonc", "--local", "--port", str(port), "--ip", "127.0.0.1", "--persist-to", st,
        "--var", "OBJECTS:do", "--var", "TEST_MODE:1", "--var", "SITES:a.test,b.test", "--var", "TZ:Asia/Tbilisi", "--var", "PUBLIC_DASHBOARD:true",
        "--var", "FLUSH_MS:100", "--var", "DASHBOARD_TOKEN:test-token"], cwd=d, stdout=log, stderr=log, start_new_session=True)
    try:
        for _ in range(90):
            try: urllib.request.urlopen(f"http://127.0.0.1:{port}/_a/api/health", timeout=2); break
            except Exception: time.sleep(1)
        else: return {"mutant": label, "error": "worker did not start"}
        t = subprocess.run(["node", os.path.join(SPIKE, "scripts/notes-test.mjs"), f"http://127.0.0.1:{port}/_a", "test-token"], capture_output=True, text=True, timeout=180)
        lines = t.stdout.strip().splitlines()
        try: out = json.loads(lines[-1]) if lines else {"fail": -1}
        except ValueError: out = {"fail": -1}  # the test crashed on the mutant's answer: caught
        return {"mutant": label, "test_ok": out.get("fail") == 0, "first": [l for l in lines if l.startswith("FAIL")][:2]}
    finally:
        os.killpg(dev.pid, signal.SIGTERM); dev.wait(); time.sleep(1)

os.makedirs(work, exist_ok=True)
base = run("baseline", None); print(json.dumps(base), flush=True)
if not base.get("test_ok"): sys.exit("baseline fails")
killed = 0
for m in M:
    r = run(m[3], m); print(json.dumps(r), flush=True)
    killed += r.get("test_ok") is False
print(json.dumps({"mutants": len(M), "killed": killed}))
