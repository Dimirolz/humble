// Access matrix (v0.4.1): every API route x {no token, wrong token, owner token} against a
// running Worker, with the expected status for PUBLIC_DASHBOARD on or off. The rule: ingest and health are open;
// a public dashboard adds only the v1 aggregate endpoints (config, sites, overview, list, realtime; not export); everything else (objects/parts, bundles,
// manifests, raw ranges, /api/query, config, the v0.3 realtime, compaction, migration, test routes) needs the
// owner token, 401 without it. Owner answers of token-only routes must not be `public` in cache-control.
// The object key comes from the owner's manifest (a real part), plus a guessed key; --object KEY adds one
// fetched earlier. Exit 1 on any mismatch.
//   node scripts/access-matrix.mjs BASE_URL --public true|false --site SITE [--test-mode] [--object KEY] [--prod] [--no-agent]
//     --prod: no test event, and compaction/migration are not called with the owner token (no writes)
//     v0.5: a fourth column, a read token (hb_ro_*, made with the owner key and revoked at the end;
//     not with --prod or --no-agent): it opens the v1 aggregates (public or not) and nothing else
//     v0.5 agentq: a fifth column, a raw-scope token (same lifecycle): what a read token opens plus
//     the raw day files /api/v1/raw/<site>/<day>.<fmt> (kind "raw": the owner key or a raw token)
//     (the owner token comes from $TOKEN or --token-file FILE; it is never printed)
import { readFileSync } from "node:fs";

const [base, ...rest] = process.argv.slice(2);
const arg = (k, d) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const isPublic = arg("--public", "true") === "true";
const site = arg("--site", "dimailin.com");
const testMode = rest.includes("--test-mode");
const prod = rest.includes("--prod");
const tf = arg("--token-file", "");
const owner = (tf ? readFileSync(tf, "utf8") : process.env.TOKEN ?? "test-token").trim();
const wrong = owner.length > 1 ? owner.slice(0, -1) + (owner.at(-1) === "x" ? "y" : "x") : "wrong";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

async function call(method, path, body, token, extra = {}) {
  const h = { "user-agent": UA, ...extra };
  if (token) h.authorization = "Bearer " + token;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const buf = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, cc: r.headers.get("cache-control") ?? "", bytes: buf.length, text: new TextDecoder().decode(buf.subarray(0, 4000)) };
}

// a real object key, from the owner's manifest (empty if the site has no parts yet)
const man = await call("GET", `/api/manifest?site=${encodeURIComponent(site)}`, undefined, owner);
let realKey = "";
try {
  const days = JSON.parse(man.text).days ?? [];
  realKey = days.flatMap((d) => d.segs.map((g) => g.k))[0] ?? "";
} catch {}
const guessed = `${site}/20765/00000000000000000000000000000000`;
const day = Math.floor(Date.now() / 86_400_000);

// [name, method, path, body, kind]; kind: "open" (anyone), "public" (anyone when public), "owner" (token only),
// "key" (the owner key or a read token)
const R = [
  ["health", "GET", "/api/health", undefined, "open"],
  ["v1 config", "GET", "/api/v1/config", undefined, "public"],
  ["v1 overview", "POST", "/api/v1/overview", { period: "30d" }, "public"],
  ["v1 list", "POST", "/api/v1/list", { period: "30d", dim: "path" }, "public"],
  ["v1 realtime", "GET", "/api/v1/realtime", undefined, "public"],
  ["v1 sites", "GET", "/api/v1/sites", undefined, "public"],
  ["v1 list channel", "POST", "/api/v1/list", { period: "12mo", dim: "channel" }, "public"],
  ["v1 export (raw events)", "GET", "/api/v1/export?day=2026-01-01", undefined, "owner"],
  ["v1 unknown", "GET", "/api/v1/nope", undefined, "owner"],
  ["config", "GET", "/api/config", undefined, "owner"],
  ["realtime (v0.3)", "GET", `/api/realtime?site=${site}`, undefined, "owner"],
  ["query", "POST", "/api/query", { queries: [{ id: "a", site, from: 0, to: Date.now() * 1000, group_by: "city" }] }, "owner"],
  ["fx", "POST", "/api/fx", { site, from: day - 30, to: day + 1, filters: [] }, "owner"],
  ["read", "POST", "/api/read", { site, reads: realKey ? [[realKey, 0, 16]] : [] }, "owner"],
  ["bundle", "GET", `/api/bundle?site=${site}&from=0&since=0&after=0`, undefined, "owner"],
  ["manifest", "GET", `/api/manifest?site=${site}`, undefined, "owner"],
  ["manifest (all)", "GET", "/api/manifest", undefined, "owner"],
  ["object (guessed)", "GET", `/api/o/${encodeURIComponent(guessed)}`, undefined, "owner"],
  ["compact", "POST", "/api/compact?site=" + site, undefined, "owner"],
  ["migrate", "POST", "/api/migrate?site=" + site, undefined, "owner"],
  ["unknown", "GET", "/api/nope", undefined, "owner"],
  ["event GET", "GET", "/api/event", undefined, "owner"],
  // v0.5 agent door: key info and read-token admin are owner-only (read tokens: scripts/agent-test.mjs)
  ["auth", "GET", "/api/auth", undefined, "key"], // {role} for any valid key: owner or read
  ["tokens list", "GET", "/api/tokens", undefined, "owner"],
  ["token revoke (unknown id)", "DELETE", "/api/tokens/zzzzzzzz", undefined, "owner"],
  // v0.5 agentq: the raw day files, a past day (an empty file is still a file)
  ["raw day parquet", "GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw"],
  ["raw day ndjson.gz", "GET", `/api/v1/raw/${site}/2026-01-01.ndjson.gz`, undefined, "raw"],
  ["raw day HEAD", "HEAD", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw"],
  ["raw day range", "GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw", { range: "bytes=0-3" }],
  ["raw other site (400 after auth)", "GET", `/api/v1/raw/other.example/2026-01-01.parquet`, undefined, "raw"],
];
if (realKey) R.push(["object (real)", "GET", `/api/o/${encodeURIComponent(realKey)}`, undefined, "owner"], ["object range (real)", "GET", `/api/o/${encodeURIComponent(realKey)}`, undefined, "owner", { range: "bytes=0-15" }]);
const extraKey = arg("--object", "");
if (extraKey) R.push(["object (fetched before)", "GET", `/api/o/${encodeURIComponent(extraKey)}`, undefined, "owner"]);
if (testMode) for (const t of ["bulk", "stats", "pause", "fxclear", "drop", "advance"]) R.push([`test ${t}`, t === "bulk" ? "POST" : "GET", `/api/test/${t}?site=${site}&on=0&t=0`, t === "bulk" ? [] : undefined, "owner"]);

let fail = 0;
const rows = [];
let ro = null, rw = null;
if (!prod && !rest.includes("--no-agent")) {
  const mk = async (scope) => {
    const r = await call("POST", "/api/tokens", { name: "access-matrix-" + scope, scope }, owner, { "content-type": "application/json" });
    let t = null;
    try { t = JSON.parse(r.text); } catch {}
    if (!t?.token || t.scope !== scope) { fail++; console.log(`${scope} token: not made (${r.status})`); return null; }
    return t;
  };
  ro = await mk("read");
  rw = await mk("raw");
}
for (const [name, method, path, body, kind, hdr] of R) {
  const cells = {};
  for (const [who, tok] of [["none", ""], ["wrong", wrong], ["owner", owner], ...(ro ? [["read", ro.token]] : []), ...(rw ? [["raw", rw.token]] : [])]) {
    if (prod && who === "owner" && method === "POST" && /compact|migrate/.test(path)) { cells[who] = "(not called)"; continue; }
    // side effects only once, as the owner: compaction is a no-op step, migrate fails without D1, test drop is a test server
    const r = await call(method, path, body, tok, hdr);
    const allowed = kind === "open" || ((kind === "public" || kind === "key") && (who === "read" || who === "raw")) || (kind === "raw" && who === "raw") || (kind === "public" && isPublic) || who === "owner";
    let ok = allowed ? r.status !== 401 : r.status === 401;
    if (!allowed && method !== "HEAD" && r.text.includes('"error":"unauthorized"') === false) ok = false;
    // a token-only answer must not be cacheable by shared caches
    if (allowed && kind !== "open" && kind !== "public" && /\bpublic\b/.test(r.cc)) ok = false;
    if (!ok) fail++;
    cells[who] = `${r.status}${r.cc ? " [" + r.cc + "]" : ""}${ok ? "" : " !!"}`;
  }
  if (!ro) cells.read = "-";
  if (!rw) cells.raw = "-";
  rows.push({ route: `${method} ${path.replace(owner, "<token>")}`.slice(0, 90), kind, ...cells });
}
// ingest stays open (one real event; skipped with --prod or --no-event)
if (!prod && !rest.includes("--no-event")) {
  const r = await call("POST", "/api/event", { d: site, u: `https://${site}/?utm_source=access-matrix`, s: "desktop" }, "", { "content-type": "text/plain" });
  const ok = r.status === 202;
  if (!ok) fail++;
  rows.push({ route: "POST /api/event", kind: "open", none: `${r.status}${ok ? "" : " !!"}`, wrong: "-", owner: "-" });
}
// MCP: initialize answers anyone (no data); tools/call without the key is a tool error `unauthorized`, with it data
// (DO mode only: --no-agent for the v0.2 D1 mode, which has no agent door)
if (!rest.includes("--no-agent")) {
  const mcp = (m, tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: m, params: m === "tools/call" ? { name: "sites", arguments: {} } : { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "access-matrix", version: "1" } } }, tok, { "content-type": "application/json" });
  const cell = async (m, tok, want) => { const r = await mcp(m, tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  const unauth = (t) => t.includes('"isError":true') && t.includes("unauthorized");
  rows.push({ route: "POST /api/mcp initialize", kind: "open", none: await cell("initialize", "", (t) => t.includes("protocolVersion")), wrong: "-", owner: "-" });
  rows.push({ route: "POST /api/mcp tools/call sites", kind: "owner", none: await cell("tools/call", "", unauth), wrong: await cell("tools/call", wrong, unauth), owner: await cell("tools/call", owner, (t) => t.includes('"isError":false')),
    read: ro ? await cell("tools/call", ro.token, (t) => t.includes('"isError":false')) : "-", raw: rw ? await cell("tools/call", rw.token, (t) => t.includes('"isError":false')) : "-" });
  // raw_export: a tool error forbidden_scope for read tokens, the recipe for raw tokens and the owner
  const rx = (tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "raw_export", arguments: { period: "7d" } } }, tok, { "content-type": "application/json" });
  const rcell = async (tok, want) => { const r = await rx(tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  const gives = (t) => !t.includes('"isError":true') && t.includes('\\"format\\":\\"parquet\\"'); // the answer is longer than the 4 KB kept
  rows.push({ route: "POST /api/mcp tools/call raw_export", kind: "raw", none: await rcell("", unauth), wrong: await rcell(wrong, unauth), owner: await rcell(owner, gives),
    read: ro ? await rcell(ro.token, (t) => t.includes("forbidden_scope")) : "-", raw: rw ? await rcell(rw.token, gives) : "-" });
}
if (rw) {
  const r = await call("DELETE", `/api/tokens/${rw.id}`, undefined, owner);
  const after = await call("GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, rw.token);
  const ok = r.status === 200 && after.status === 401;
  if (!ok) fail++;
  rows.push({ route: "raw token revoked -> GET raw day", kind: "raw", none: "-", wrong: "-", owner: `${r.status}`, read: "-", raw: `${after.status}${ok ? "" : " !!"}` });
}
if (ro) {
  const r = await call("DELETE", `/api/tokens/${ro.id}`, undefined, owner);
  if (r.status !== 200) fail++;
  const after = await call("GET", "/api/v1/config", undefined, ro.token);
  const ok = isPublic ? after.status === 200 : after.status === 401;
  if (!ok) fail++;
  rows.push({ route: "read token revoked -> GET /api/v1/config", kind: isPublic ? "public" : "owner", none: "-", wrong: "-", owner: `${r.status}`, read: `${after.status}${ok ? "" : " !!"}` });
}
for (const r of rows) console.log([r.route.padEnd(70), r.kind.padEnd(6), String(r.none).padEnd(28), String(r.wrong).padEnd(28), String(r.owner).padEnd(28), String(r.read ?? "-").padEnd(28), r.raw ?? "-"].join(" "));
console.log(JSON.stringify({ public: isPublic, testMode, routes: rows.length, realObject: !!realKey, readToken: !!ro, rawToken: !!rw, fail }));
process.exit(fail ? 1 : 0);
