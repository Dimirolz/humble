#!/usr/bin/env python3
"""Mutation check of the v0.6 AI agents: the classifier (src/core/traffic.ts), the side tables
(storage.ts), the DO's agent ingest and reads (sitelog.ts), the API v1 parser (v1.ts) and the MCP tools (mcp.ts).
Each mutant edits a scratch copy of the spike and must make scripts/traffic-test.ts or scripts/agents-test.ts
fail. The Worker's routing (do.ts: an agent goes to the side tables, a bot's named drop) is covered by
scripts/bots-http.mjs and do-http.ts --agents inside worker-diff.sh.
  python3 -I scripts/agents-mutants.py WORKDIR [NAME ...]"""
import json, os, shutil, subprocess, sys, time

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T, S, L, V, P = "src/core/traffic.ts", "src/adapters/do/storage.ts", "src/adapters/do/sitelog.ts", "src/core/v1.ts", "src/core/mcp.ts"
M = [
    # the classifier
    ("no-js-agent", T, "!SCREENS.has(b.s)) return null;", "false) return null;"),
    ("ua-agent-ignored", T, 'if (n && n.c === "A") return { name: n.id, via: "ua" };', ""),
    ("generic-beats-specific", T, "if (specific.length) hs = specific;", ""),
    # Equivalent mutants left out (no answer can tell them apart): INSERT OR REPLACE for agent_v (a visitor is only
    # pushed once per process: the memory set), pushing a visitor without the SQLite check (INSERT OR IGNORE), keeping
    # the memory set across a wake (it only ever holds rows that are stored; writeSide clears it on a failed write).
    # (not a mutant: "a match inside a longer one gives way" is equivalent with the shipped lists: no generic tool's
    # pattern contains a named product's, and among names the longest wins anyway; kept for parity with AgentCake)
    ("signer-ignored", T, "if (signer) return { name: signer, via: \"signature\" };", ""),
    ("unknown-signer-null", T, 'if (!m) return "signed-agent";', "if (!m) return null;"),
    ("webdriver-ignored", T, 'if (w & W_WEBDRIVER) return { name: "webdriver", via: "webdriver" };', ""),
    ("rewritten-ignored", T, 'if (w & W_UA_REWRITTEN) return { name: "ua-rewritten", via: "ua-rewritten" };', ""),
    ("bot-is-agent", T, "if (n && n.c === \"G\") return", "if (n) return"),
    ("token-any-before", T, "(!prev || TOKEN_BEFORE.includes(prev))", "true"),
    ("versioned-no-slash", T, 'p.m === "v" ? next === "/"', 'p.m === "v" ? true'),
    ("word-any-prefix", T, 'p.m === "w" ? !prev || !alnum(prev)', 'p.m === "w" ? true'),
    ("prefilter-skips-regex", T, " && !regexes.some((r) => r.test(ua))", ""),
    ("unnamed-drop", T, 'return n ? reason + "/" + n.id : reason;', "return reason;"),
    # storage
    ("upsert-overwrites", S, "ON CONFLICT (slot, agent, kind, key) DO UPDATE SET n = n + excluded.n", "ON CONFLICT (slot, agent, kind, key) DO UPDATE SET n = excluded.n"),
    ("hits-no-path-cut", S, "AND kind = 0 AND key = ? GROUP BY agent, kind\", a, b, path", "GROUP BY agent, kind\", a, b"),
    ("keys-no-agent-cut", S, '(agent === null ? "" : " AND agent = ?")', '(agent === null ? "" : " AND ? IS NOT NULL")'),
    ("sweep-all", S, 'DELETE FROM agents WHERE slot < (SELECT max(slot) FROM agents) - ?", slots', 'DELETE FROM agents WHERE slot < (SELECT max(slot) FROM agents) + 1 - ? * 0", slots'),
    ("sweep-none", S, 'this.q("DELETE FROM agents WHERE slot < (SELECT max(slot) FROM agents) - ?", slots);', ""),
    # the DO
    ("agent-id-unchecked", L, '|| !AGENT_ID_RE.test(a.agent)) return { ok: false, reason: "BadAgent" };', ') return { ok: false, reason: "BadAgent" };'),
    ("event-as-pageview", L, 'const event = typeof body?.n === "string" && body.n !== "" && body.n !== "pageview";', "const event = false;"),
    ("seen-mem-skips-new", L, "if (!this.agentSeenMem.has(vk)) {", "if (this.agentSeenMem.has(vk)) {"),
    ("no-coalesce", L, "if (this.o.virtual || t - this.lastSideWrite >= this.o.flushMs) {", "if (true) {"),
    ("read-before-write", L, "    this.writeSide(); // pending side rows first: a read sees every acknowledged agent hit\n", ""),
    ("prev-is-current", L, "this.agentRows(S(r.prevFromUs), S(r.prevClipUs), path)", "this.agentRows(a, b, path)"),
    ("block-ignores-path", L, "const cur = this.agentRows(a, b, path);", "const cur = this.agentRows(a, b, null);"),
    ("agents-under-any-filter", L, "const agents = ap === undefined ? null : this.agentsBlock(plan.r, nowUs, ap);", "const agents = this.agentsBlock(plan.r, nowUs, ap ?? null);"),
    ("list-no-search", L, "    if (search) {\n      const q = search.toLowerCase();", "    if (false) {\n      const q = search.toLowerCase();"),
    ("list-agent-ignored", L, "this.agentPages(a, b, dim === \"agent_event\" ? 1 : 0, agent,", "this.agentPages(a, b, dim === \"agent_event\" ? 1 : 0, null,"),
    ("title-from-agent-only", L, "if (!event && given && given.trim()) this.noteTitle(r.path, r.title);", "if (!event) this.noteTitle(r.path, r.title);"),
    ("ua-in-hash-dropped", L, "visitorHash(await this.salt(day), r.site, f.ip, f.ua)", "visitorHash(await this.salt(day), r.site, \"\", f.ua)"),
    # API v1
    ("parser-any-filter", V, '  if ((AGENT_DIMS as readonly string[]).includes(b.dim) && agentPath(q) === undefined) throw new V1Error("filters: the agent lists take a path filter only");\n', ""),
    ("parser-agent-any-dim", V, "(!(AGENT_DIMS as readonly string[]).includes(b.dim) || typeof agent", "(typeof agent"),
    ("agentpath-any", V, 'if (q.filters.some((f) => f.dim !== "path")) return undefined;', ""),
    # MCP
    ("mcp-no-unknown-check", P, "  if (agent && !rows.length) {\n", "  if (false) {\n"),
    ("mcp-agent-not-passed", P, "  const ext = { agent };\n", "  const ext = { agent: null };\n"),
    ("mcp-overview-no-agents", P, "  if (!g) return { unavailable:", "  if (true) return { unavailable:"),
]


def apply(root, m):
    name, f, old, new = m[:4]
    p = os.path.join(root, f)
    s = open(p).read()
    if len(m) > 4:  # replace the n-th occurrence only
        i = -1
        for _ in range(m[4] + 1):
            i = s.index(old, i + 1)
        s = s[:i] + new + s[i + len(old):]
    else:
        assert s.count(old) == 1, (name, f, s.count(old))
        s = s.replace(old, new)
    open(p, "w").write(s)


def test(root, log):
    with open(log, "w") as out:
        for t in ("scripts/traffic-test.ts", "scripts/agents-test.ts"):
            r = subprocess.run(["timeout", "120", "node", "--experimental-transform-types", "--no-warnings", t], cwd=root, stdout=out, stderr=subprocess.STDOUT)
            if r.returncode != 0:
                return True
    return False


def main():
    work = os.path.abspath(sys.argv[1]); only = sys.argv[2:]
    os.makedirs(work, exist_ok=True)
    res = {}
    for m in [("(none)", None, None, None)] + [m for m in M if not only or m[0] in only]:
        name = m[0]
        root = os.path.join(work, "src-copy")
        shutil.rmtree(root, ignore_errors=True)
        shutil.copytree(SPIKE, root, ignore=shutil.ignore_patterns("node_modules", ".wrangler", "target", "public", "third_party"), symlinks=True)
        os.symlink(os.path.join(SPIKE, "node_modules"), os.path.join(root, "node_modules"))
        if m[1]:
            apply(root, m)
        t = time.time()
        caught = test(root, os.path.join(work, name.strip("()") + ".log"))
        res[name] = ("BASELINE FAIL" if caught else "pass") if name == "(none)" else "caught" if caught else "ESCAPED"
        print(f"{name:28s} {res[name]:8s} {time.time() - t:4.0f}s", flush=True)
    n = [k for k in res if k != "(none)"]
    print(json.dumps({"baseline": res.get("(none)"), "caught": sum(res[k] == "caught" for k in n), "mutants": len(n), "escaped": [k for k in n if res[k] != "caught"]}))
    sys.exit(0 if res.get("(none)") == "pass" and all(res[k] == "caught" for k in n) else 1)


main()
