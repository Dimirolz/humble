#!/usr/bin/env python3
# Mutation check of the installer's agent token: each mutant edits a copy of cli/humble.mjs next to
# the real one (so the runtime is the same), and scripts/installer-test.mjs must fail. Baseline first (must pass).
#   python3 -I scripts/installer-mutants.py WORKDIR [PORT]
import os, subprocess, sys

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
work = sys.argv[1]; port = sys.argv[2] if len(sys.argv) > 2 else "8832"
CLI = os.path.join(SPIKE, "cli/humble.mjs")
MUT = os.path.join(SPIKE, "cli/humble.mutant.mjs")
M = [
  ('const AGENT_SCOPE = "annotate";', 'const AGENT_SCOPE = "read";', "the default goes back to read"),
  ('body: { name: "agent", scope: AGENT_SCOPE }', 'body: { name: "agent" }', "the scope is not sent (server default read)"),
  ('if (r.status === 200 && r.json?.role === AGENT_SCOPE) return false;', 'if (r.status === 200) return false;', "a live token of another scope is kept"),
  ('    if (r.status === 200 && keys.read.id) await api(c, `tokens/${keys.read.id}`, { key: keys.owner, method: "DELETE" });\n', '', "the replaced token is not revoked"),
  ('read_token: keys.read?.token ?? null, token_scope: keys.read ? AGENT_SCOPE : null,', 'read_token: keys.read?.token ?? null,', "init JSON without token_scope"),
  ('mcp: { url: mcpUrl(c), token_scope: AGENT_SCOPE, registered', 'mcp: { url: mcpUrl(c), registered', "connect JSON without token_scope"),
  ('const AGENT_SCOPE = "annotate";', 'const AGENT_SCOPE = "annotate,raw";', "the agent also gets raw"),
]
src = open(CLI).read()
def run(label, text):
    open(MUT, "w").write(text)
    r = subprocess.run(["node", os.path.join(SPIKE, "scripts/installer-test.mjs"), os.path.join(work, "t"), port, MUT], capture_output=True, text=True, timeout=900)
    fails = [l for l in r.stdout.splitlines() if l.startswith("FAIL")]
    return r.returncode, fails
os.makedirs(work, exist_ok=True)
try:
    rc, fails = run("baseline", src)
    print(f"baseline: rc={rc} fails={len(fails)}", flush=True)
    if rc != 0:
        print("\n".join(fails)); sys.exit(2)
    caught = 0
    for old, new, label in M:
        assert src.count(old) == 1, ("pattern not unique/found", label)
        rc, fails = run(label, src.replace(old, new))
        caught += rc != 0
        print(f"{'CAUGHT' if rc else 'ESCAPED'}  {label}  ({len(fails)} fails{': ' + fails[0][:140] if fails else ''})", flush=True)
    print(f"{caught}/{len(M)} caught")
    sys.exit(0 if caught == len(M) else 1)
finally:
    if os.path.exists(MUT): os.remove(MUT)
