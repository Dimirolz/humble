#!/usr/bin/env python3
# Mutation check of the agent door: each mutant is applied to a frozen copy of the spike, a
# test-mode wrangler dev is started on it, and scripts/agent-test.mjs must fail. Baseline first (must pass).
#   python3 -I scripts/agent-mutants.py WORKDIR [PORT] [LABEL ...]   (labels: only those mutants)
import json, os, shutil, signal, subprocess, sys, time, urllib.request

SPIKE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
work = sys.argv[1]; port = int(sys.argv[2]) if len(sys.argv) > 2 else 8802
M = [
  ("src/adapters/do/tokens.ts", "if (!r || r.revoked) return null;", "if (!r) return null;", "a revoked token still checks"),
  ("src/adapters/cloudflare/agent.ts", 'if (same(k, cfg.ownerToken)) return { role: "owner"', 'if (k) return { role: "owner"', "any key is the owner"),
  ("src/adapters/cloudflare/agent.ts", '(await roleOf(req, env, cfg)) !== "owner"', '(await roleOf(req, env, cfg)) === null', "a read token manages tokens"),
  ("src/adapters/cloudflare/agent.ts", "cache.clear(); // this isolate", "// this isolate", "revocation waits for the cache"),
  ("src/adapters/cloudflare/agent.ts", "if (!/^hb_(ro|an)_[a-z0-9]{8}_[A-Za-z0-9_-]{20,64}$/.test(k)) return null;", "", "no token shape check (any string costs a DO request)"),
  ("src/adapters/cloudflare/do.ts", 'if (!((PUBLIC_PATHS.has(path) && role && role', 'if (!((true && role && role', "read tokens open raw endpoints"),
  ("src/adapters/cloudflare/do.ts", 'site.startsWith("~") || ', "", "~install readable as a site"),
  ("src/core/mcp.ts", "if (!role) return toolResult", "if (false) return toolResult", "tools without a token"),
  ("src/core/mcp.ts", "previous: nice(p)", "previous: nice(t)", "previous = current"),
  ("src/core/mcp.ts", "round((100 * (cur - prev)) / prev)", "round((100 * (cur - prev)) / cur)", "change % on the wrong base"),
  ("src/core/mcp.ts", "if (!b.sites.includes(host)) throw", "if (false) throw", "unknown sites pass"),
  ("src/core/mcp.ts", "localMidnight(addDays(date, 1), b.tz)", "localMidnight(addDays(date, 2), b.tz)", "export day covers two days"),
  ("src/core/mcp.ts", 'intArg(a.limit, 10, 1, 100, "limit")', 'intArg(a.limit, 100, 0, 100, "limit")', "list limit default/min"),
  ("src/core/mcp.ts", "PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0]", "PROTOCOLS[0]", "protocol version not negotiated"),
  ("src/core/mcp.ts", "if (isNote) return null;", "", "notifications get answers"),
  ("src/core/mcp.ts", "o.prevSeries[i]?.visitors", "o.series[i]?.visitors", "series previous = current"),
  ("src/core/mcp.ts", 'date > today) throw', 'date > "9999") throw', "future dates accepted"),
  ("src/core/mcp.ts", 'r.key === "" ? "(none)" : r.key', "r.key", "empty key not named"),
  ("src/core/mcp.ts", "off = offsetMs(tz, ms), d =", "off = 0, d =", "times in UTC, not the site tz"),
  ("src/core/mcp.ts", "if (s === undefined || s === null || s === \"\") {\n    if (b.sites.length === 1) return b.sites[0];", "if (s === undefined || s === null || s === \"\") {\n    return b.sites[0];", "several sites: silently the first"),
  # v0.5 integration: the MCP over the merged API
  ("src/core/mcp.ts", "export const PERIODS: Period[] = [...V1_PERIODS];", 'export const PERIODS: Period[] = ["today", "7d", "30d"];', "MCP knows only the v0.4 periods"),
  ("src/core/mcp.ts", "from: a.from, to: a.to, granularity", "from: undefined, to: undefined, granularity", "custom range ignored"),
  ("src/core/mcp.ts", "      channel = c;\n", "", "channel parts ignored"),
  ("src/core/mcp.ts", 'channels: keyed("channel", o.lists.channel.rows', 'channels: keyed("channel", o.lists.ref_host.rows', "top channels are referrers"),
  ("src/core/mcp.ts", "...(o.dropped ? { bots_dropped", "...(false ? { bots_dropped", "dropped counters not reported"),
  ("src/core/mcp.ts", "const DAY_DIMS: readonly Dim[] = FILTER_DIMS;", "const DAY_DIMS: readonly Dim[] = DIMS;", "export_day without the new lists"),
  ("src/core/mcp.ts", '...(r.title ? { title: r.title } : {}),\n    ...(r.dim', '\n    ...(r.dim', "titles dropped from lists"),
  ("src/core/http.ts", '"/api/v1/realtime"]);', '"/api/v1/realtime", "/api/v1/export"]);', "read tokens open the raw export"),
  # v0.5 agentq: the query tool, raw scope, raw_export, raw day files
  ("src/adapters/cloudflare/do.ts", '(raw && role !== "owner" && can(role, "raw"))', '(raw && role !== null)', "read tokens open the raw files"),
  ("src/adapters/cloudflare/do.ts", 'if (day > today) return json({ error: "future_day"', 'if (false) return json({ error: "future_day"', "future raw days accepted"),
  ("src/adapters/cloudflare/do.ts", 'if (req.method === "HEAD") return new Response(null, { headers: { ...h, "content-length": String(size) } });', '', "HEAD without content-length"),
  ("src/adapters/cloudflare/do.ts", "if (!r) return new Response(null, { status: 416, headers: { ...h,", "if (false) return new Response(null, { status: 416, headers: { ...h,", "bad ranges not 416"),
  ("src/adapters/cloudflare/agent.ts", "{ role: storedScope(r.scope), name: r.name", '{ role: "raw", name: r.name', "every token is raw"),
  ("src/adapters/cloudflare/agent.ts", "if (!s) return err(400, \"bad_scope\"", "if (false) return err(400, \"bad_scope\"", "any scope string accepted"),
  ("src/core/agentq.ts", 'if (!can(role as Role, "raw"))', "if (role === null)", "raw_export for read tokens"),
  # v0.5 merge: the scope model (src/core/scopes.ts)
  ("src/core/scopes.ts", '(!!role && role.split(",").includes(g))', "!!role", "every token holds every grant"),
  ("src/core/scopes.ts", 'if (p !== "read" && !(GRANTS as readonly string[]).includes(p)) return null;', "if (false) return null;", "unknown scope names accepted"),
  ("src/core/scopes.ts", "const g = GRANTS.filter((x) => set.has(x));", "const g = GRANTS.filter((x) => set.has(x)).slice(0, 1);", "annotate,raw loses raw"),
  ("src/core/scopes.ts", 's.split(",").includes("annotate") ? "hb_an_" : "hb_ro_"', '"hb_ro_"', "annotate tokens look read-only"),
  ("src/core/agentq.ts", "...(days <= 7 ? { urls:", "...(days <= 31 ? { urls:", "raw_export lists 30 urls"),
  ("src/core/agentq.ts", 'if (c === "Direct") throw bad(', "if (false) throw bad(", "Direct accepted as a filter"),
  ("src/core/raw.ts", "e.ts - p.ts > GAP_US", "e.ts - p.ts > 0", "every hit its own visit"),
  ("src/core/raw.ts", "all[i].ts >= fromUs && all[i].ts < toUs", "all[i].ts >= 0 && all[i].ts < toUs", "raw day leaks the previous UTC day"),
  ("src/core/raw.ts", "(e.strs[I_MEDIUM] ? channelOfMedium(e.strs[I_MEDIUM]) :", "(false ? channelOfMedium(e.strs[I_MEDIUM]) :", "utm_medium ignored for channel"),
]

def copy(dst):
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(SPIKE, dst, ignore=shutil.ignore_patterns("node_modules", ".wrangler", "target", "public", "runtime", "*.tgz", ".solid-dist"))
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
        "--var", "OBJECTS:do", "--var", "TEST_MODE:1", "--var", "SITES:a.test,b.test", "--var", "TZ:Asia/Tbilisi", "--var", "PUBLIC_DASHBOARD:false",
        "--var", "FLUSH_MS:100", "--var", "DASHBOARD_TOKEN:test-token"], cwd=d, stdout=log, stderr=log, start_new_session=True)
    try:
        for _ in range(90):
            try: urllib.request.urlopen(f"http://127.0.0.1:{port}/_a/api/health", timeout=2); break
            except Exception: time.sleep(1)
        else: return {"mutant": label, "error": "worker did not start"}
        t = subprocess.run(["node", os.path.join(SPIKE, "scripts/agent-test.mjs"), f"http://127.0.0.1:{port}/_a", "test-token"], capture_output=True, text=True, timeout=180)
        out = json.loads(t.stdout.strip().splitlines()[-1]) if t.stdout.strip() else {"ok": False, "crash": t.stderr[-300:]}
        return {"mutant": label, "test_ok": out.get("ok"), "failed": [x["name"] for x in out.get("failed", [])][:3], "crash": out.get("crash")}
    finally:
        os.killpg(dev.pid, signal.SIGTERM); dev.wait(); time.sleep(1)

os.makedirs(work, exist_ok=True)
base = run("baseline", None); print(json.dumps(base), flush=True)
if not base.get("test_ok"): sys.exit("baseline fails")
killed = 0
if len(sys.argv) > 3: M = [m for m in M if m[3] in sys.argv[3:]]
for m in M:
    r = run(m[3], m); print(json.dumps(r), flush=True)
    killed += r.get("test_ok") is False
print(json.dumps({"mutants": len(M), "killed": killed}))
