// Access matrix: every API route x {no key, wrong key, owner key, read, annotate and raw tokens} against a running
// Worker, with the expected status for PUBLIC_DASHBOARD on or off. The rule: ingest and health are open; a public
// dashboard adds only the v1 aggregates (config, sites, overview, list, realtime); everything else answers 401 without
// a key. Kinds:
//   open    anyone                          public  anyone when public, else any key
//   key     any key                         owner   the owner key only
//   notes   reading annotations: any key; anyone when public
//   write   changing annotations: the owner or an annotate token (a read or raw token gets 403 read_only)
//   raw     the raw day files: the owner or a raw token
// Answers that needed a key must not be `public` in cache-control. The tokens are made with the owner key and revoked at
// the end, and a revoked token must stop working. Exit 1 on any mismatch.
//   TOKEN=<owner key> node test/access-matrix.mjs BASE_URL --public true|false --site SITE [--test-mode]

const [base, ...rest] = process.argv.slice(2);
const arg = (k, d) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const isPublic = arg("--public", "true") === "true";
const site = arg("--site", "a.test");
const testMode = rest.includes("--test-mode");
const owner = (process.env.TOKEN ?? "test-token").trim();
const wrong = owner.length > 1 ? owner.slice(0, -1) + (owner.at(-1) === "x" ? "y" : "x") : "wrong";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

async function call(method, path, body, token, extra = {}, full = false) {
  const h = { "user-agent": UA, ...extra };
  if (token) h.authorization = "Bearer " + token;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const buf = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, cc: r.headers.get("cache-control") ?? "", bytes: buf.length, text: new TextDecoder().decode(full ? buf : buf.subarray(0, 4000)) };
}

// [name, method, path, body, kind, headers]
const R = [
  ["health", "GET", "/api/health", undefined, "open"],
  ["v1 config", "GET", "/api/v1/config", undefined, "public"],
  ["v1 overview", "POST", "/api/v1/overview", { period: "30d" }, "public"],
  ["v1 list", "POST", "/api/v1/list", { period: "30d", dim: "path" }, "public"],
  ["v1 realtime", "GET", "/api/v1/realtime", undefined, "public"],
  ["v1 sites", "GET", "/api/v1/sites", undefined, "public"],
  ["v1 list channel", "POST", "/api/v1/list", { period: "12mo", dim: "channel" }, "public"],
  // aggregates like the other lists (public when public)
  ["v1 list agents", "POST", "/api/v1/list", { period: "30d", dim: "agent" }, "public"],
  ["v1 list one agent's pages", "POST", "/api/v1/list", { period: "30d", dim: "agent_page", agent: "webdriver" }, "public"],
  ["v1 export (raw events)", "GET", "/api/v1/export?day=2026-01-01", undefined, "owner"],
  ["v1 unknown", "GET", "/api/v1/nope", undefined, "owner"],
  ["realtime", "GET", `/api/realtime?site=${site}`, undefined, "owner"],
  ["query", "POST", "/api/query", { queries: [{ id: "a", site, from: 0, to: Date.now() * 1000, group_by: "city" }] }, "owner"],
  ["compact", "POST", "/api/compact?site=" + site, undefined, "owner"],
  ["unknown", "GET", "/api/nope", undefined, "owner"],
  ["event GET", "GET", "/api/event", undefined, "owner"],
  // key info and read-token admin are owner-only (read tokens: test/agent-test.mjs)
  ["auth", "GET", "/api/auth", undefined, "key"], // {role} for any valid key: owner or read
  ["tokens list", "GET", "/api/tokens", undefined, "owner"],
  ["token revoke (unknown id)", "DELETE", "/api/tokens/zzzzzzzz", undefined, "owner"],
  // annotations
  ["annotations list", "GET", "/api/v1/annotations", undefined, "notes"],
  ["annotation create", "POST", "/api/v1/annotations", { date: "2026-01-01", text: "access-matrix" }, "write"],
  ["annotation update (unknown id)", "PATCH", "/api/v1/annotations/999999", { text: "x" }, "write"],
  ["annotation delete (unknown id)", "DELETE", "/api/v1/annotations/999999", undefined, "write"],
  // the raw day files, a past day (an empty file is still a file)
  ["raw day parquet", "GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw"],
  ["raw day ndjson.gz", "GET", `/api/v1/raw/${site}/2026-01-01.ndjson.gz`, undefined, "raw"],
  ["raw day HEAD", "HEAD", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw"],
  ["raw day range", "GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, "raw", { range: "bytes=0-3" }],
  ["raw other site (400 after auth)", "GET", `/api/v1/raw/other.example/2026-01-01.parquet`, undefined, "raw"],
];
if (testMode) for (const t of ["bulk", "stats", "pause", "fxclear", "drop", "advance"]) R.push([`test ${t}`, t === "bulk" ? "POST" : "GET", `/api/test/${t}?site=${site}&on=0&t=0`, t === "bulk" ? [] : undefined, "owner"]);

let fail = 0;
const rows = [];
let ro = null, an = null, rw = null;
{
  const mk = async (scope, prefix) => {
    const r = await call("POST", "/api/tokens", { name: "access-matrix-" + scope, scope }, owner, { "content-type": "application/json" });
    let t = null;
    try { t = JSON.parse(r.text); } catch {}
    if (!t?.token?.startsWith(prefix) || t.scope !== scope) { fail++; console.log(`${scope} token: not made (${r.status})`); return null; }
    return t;
  };
  ro = await mk("read", "hb_ro_");
  an = await mk("annotate", "hb_an_");
  rw = await mk("raw", "hb_ro_");
}
for (const [name, method, path, body, kind, hdr] of R) {
  const cells = {};
  for (const [who, tok] of [["none", ""], ["wrong", wrong], ["owner", owner], ...(ro ? [["read", ro.token]] : []), ...(an ? [["annotate", an.token]] : []), ...(rw ? [["raw", rw.token]] : [])]) {
    const r = await call(method, path, body, tok, hdr);
    const tokenish = who === "read" || who === "annotate" || who === "raw";
    const allowed = kind === "open" || ((kind === "public" || kind === "key" || kind === "notes") && tokenish) || ((kind === "public" || kind === "notes") && isPublic) || who === "owner" ||
      (kind === "write" && who === "annotate") || (kind === "raw" && who === "raw");
    let ok = allowed ? r.status !== 401 && r.status !== 403 : r.status === 401;
    if (!allowed && method !== "HEAD" && r.text.includes('"error":"unauthorized"') === false) ok = false;
    // a token without the annotate scope on an annotation write: 403 read_only (a valid key, just not allowed to write)
    if (kind === "write" && (who === "read" || who === "raw")) ok = r.status === 403 && r.text.includes('"read_only"');
    // a token-only answer must not be cacheable by shared caches
    if (allowed && kind !== "open" && kind !== "public" && /\bpublic\b/.test(r.cc)) ok = false;
    if (!ok) fail++;
    cells[who] = `${r.status}${r.cc ? " [" + r.cc + "]" : ""}${ok ? "" : " !!"}`;
  }
  if (!ro) cells.read = "-";
  if (!an) cells.annotate = "-";
  if (!rw) cells.raw = "-";
  rows.push({ route: `${method} ${path.replace(owner, "<token>")}`.slice(0, 90), kind, ...cells });
}
// ingest stays open
{
  const r = await call("POST", "/api/event", { d: site, u: `https://${site}/?utm_source=access-matrix`, s: "desktop" }, "", { "content-type": "text/plain" });
  const ok = r.status === 202;
  if (!ok) fail++;
  rows.push({ route: "POST /api/event", kind: "open", none: `${r.status}${ok ? "" : " !!"}`, wrong: "-", owner: "-" });
}
// outside the API: 404 for an unknown path whatever the method, with a body or without; 405 for writing to a file
for (const [method, path, body, want] of [["GET", "/nope", undefined, 404], ["POST", "/nope", undefined, 404], ["POST", "/nope", "x=1", 404], ["PUT", "/nope", "x", 404], ["DELETE", "/nope", undefined, 404], ["OPTIONS", "/nope", undefined, 404], ["POST", "/", "x=1", 405]]) {
  const r = await call(method, path, body, "");
  const ok = r.status === want;
  if (!ok) fail++;
  rows.push({ route: `${method} ${path}${body ? " with a body" : ""}`, kind: "open", none: `${r.status}${ok ? "" : " !!"}`, wrong: "-", owner: "-" });
}
// MCP: initialize answers anyone (no data); tools/call without the key is a tool error `unauthorized`, with it data
{
  const mcp = (m, tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: m, params: m === "tools/call" ? { name: "sites", arguments: {} } : { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "access-matrix", version: "1" } } }, tok, { "content-type": "application/json" });
  const cell = async (m, tok, want) => { const r = await mcp(m, tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  const unauth = (t) => t.includes('"isError":true') && t.includes("unauthorized");
  rows.push({ route: "POST /api/mcp initialize", kind: "open", none: await cell("initialize", "", (t) => t.includes("protocolVersion")), wrong: "-", owner: "-" });
  rows.push({ route: "POST /api/mcp tools/call sites", kind: "owner", none: await cell("tools/call", "", unauth), wrong: await cell("tools/call", wrong, unauth), owner: await cell("tools/call", owner, (t) => t.includes('"isError":false')),
    read: ro ? await cell("tools/call", ro.token, (t) => t.includes('"isError":false')) : "-", annotate: an ? await cell("tools/call", an.token, (t) => t.includes('"isError":false')) : "-",
    raw: rw ? await cell("tools/call", rw.token, (t) => t.includes('"isError":false')) : "-" });
  // annotate over MCP: read and raw tokens get read_only, an annotate token writes (a private note)
  const ann = (tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "annotate", arguments: { site, date: "2026-01-02", text: "access-matrix mcp" } } }, tok, { "content-type": "application/json" });
  const c2 = async (tok, want) => { if (!tok) return "-"; const r = await ann(tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  rows.push({ route: "POST /api/mcp tools/call annotate", kind: "write", none: await c2("", unauth), wrong: await c2(wrong, unauth), owner: await c2(owner, (t) => t.includes('"isError":false')),
    read: await c2(ro?.token, (t) => t.includes("read_only")), annotate: await c2(an?.token, (t) => t.includes('"isError":false') && t.includes("private")), raw: await c2(rw?.token, (t) => t.includes("read_only")) });
  // raw_export: a tool error forbidden_scope for read and annotate tokens, the recipe for raw tokens and the owner
  const rx = (tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "raw_export", arguments: { site, period: "7d" } } }, tok, { "content-type": "application/json" });
  const rcell = async (tok, want) => { if (tok === null) return "-"; const r = await rx(tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  const gives = (t) => !t.includes('"isError":true') && t.includes('\\"format\\":\\"parquet\\"'); // the answer is longer than the 4 KB kept
  const forbidden = (t) => t.includes("forbidden_scope");
  rows.push({ route: "POST /api/mcp tools/call raw_export", kind: "raw", none: await rcell("", unauth), wrong: await rcell(wrong, unauth), owner: await rcell(owner, gives),
    read: await rcell(ro?.token ?? null, forbidden), annotate: await rcell(an?.token ?? null, forbidden), raw: await rcell(rw?.token ?? null, gives) });
}
// revocation: at once in this isolate, elsewhere within a minute (TOKEN_TTL_MS in src/adapters/cloudflare/agent.ts)
const revoke = async (t) => (await call("DELETE", `/api/tokens/${t.id}`, undefined, owner)).status;
if (an) {
  const r = { status: await revoke(an) };
  if (r.status !== 200) fail++;
  const after = await call("POST", "/api/v1/annotations", { date: "2026-01-03", text: "after revoke" }, an.token, { "content-type": "application/json" });
  const ok = after.status === 401;
  if (!ok) fail++;
  rows.push({ route: "annotate token revoked -> POST /api/v1/annotations", kind: "write", none: "-", wrong: "-", owner: `${r.status}`, read: "-", annotate: `${after.status}${ok ? "" : " !!"}` });
}
if (rw) {
  const r = { status: await revoke(rw) };
  const after = await call("GET", `/api/v1/raw/${site}/2026-01-01.parquet`, undefined, rw.token);
  const ok = r.status === 200 && after.status === 401;
  if (!ok) fail++;
  rows.push({ route: "raw token revoked -> GET raw day", kind: "raw", none: "-", wrong: "-", owner: `${r.status}`, read: "-", raw: `${after.status}${ok ? "" : " !!"}` });
}
if (ro) {
  const r = { status: await revoke(ro) };
  if (r.status !== 200) fail++;
  const after = await call("GET", "/api/v1/config", undefined, ro.token);
  const ok = isPublic ? after.status === 200 : after.status === 401;
  if (!ok) fail++;
  rows.push({ route: "read token revoked -> GET /api/v1/config", kind: isPublic ? "public" : "owner", none: "-", wrong: "-", owner: `${r.status}`, read: `${after.status}${ok ? "" : " !!"}` });
}
for (const r of rows) console.log([r.route.padEnd(70), r.kind.padEnd(6), String(r.none).padEnd(28), String(r.wrong).padEnd(28), String(r.owner).padEnd(28), String(r.read ?? "-").padEnd(28), String(r.annotate ?? "-").padEnd(28), r.raw ?? "-"].join(" "));
console.log(JSON.stringify({ public: isPublic, testMode, routes: rows.length, readToken: !!ro, annotateToken: !!an, rawToken: !!rw, fail }));
process.exit(fail ? 1 : 0);
