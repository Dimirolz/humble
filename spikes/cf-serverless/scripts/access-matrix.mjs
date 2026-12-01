// Access matrix (v0.4.1): every API route x {no token, wrong token, owner token} against a
// running Worker, with the expected status for PUBLIC_DASHBOARD on or off. The rule: ingest and health are open;
// a public dashboard adds only the v1 aggregate endpoints (config, sites, overview, list, realtime; not export); everything else (objects/parts, bundles,
// manifests, raw ranges, /api/query, config, the v0.3 realtime, compaction, migration, test routes) needs the
// owner token, 401 without it. Owner answers of token-only routes must not be `public` in cache-control.
// The object key comes from the owner's manifest (a real part), plus a guessed key; --object KEY adds one
// fetched earlier. Exit 1 on any mismatch.
//   node scripts/access-matrix.mjs BASE_URL --public true|false --site SITE [--test-mode] [--object KEY] [--prod] [--no-agent]
//     --prod: no test event, and compaction/migration are not called with the owner token (no writes)
//     --prod-agent (with --prod): also the read/annotate/raw token columns on production; the tokens are revoked and
//       the matrix's own notes (text "access-matrix…", dated 2026-01-0x) deleted at the end
//     v0.5: a fourth column, a read token (hb_ro_*, made with the owner key and revoked at the end;
//     not with --prod or --no-agent): it opens the v1 aggregates (public or not) and nothing else
//     v0.5 N4: a fifth column, an annotate token (hb_an_*): read rights + the annotation writes;
//     kinds "notes" (GET /api/v1/annotations: any key; anyone when public) and "write" (POST/PATCH/DELETE: the owner
//     key or an annotate token; a read or raw token gets 403 read_only, no key 401)
//     v0.5 agentq: a sixth column, a raw-scope token (same lifecycle): what a read token opens plus
//     the raw day files /api/v1/raw/<site>/<day>.<fmt> (kind "raw": the owner key or a raw token)
//     v0.5 merge: one matrix with read, annotate and raw columns (src/core/scopes.ts)
//     (the owner token comes from $TOKEN or --token-file FILE; it is never printed)
import { readFileSync } from "node:fs";

const [base, ...rest] = process.argv.slice(2);
const arg = (k, d) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d);
const isPublic = arg("--public", "true") === "true";
const site = arg("--site", "dimailin.com");
const testMode = rest.includes("--test-mode");
const prod = rest.includes("--prod");
const prodAgent = prod && rest.includes("--prod-agent");
const tf = arg("--token-file", "");
const owner = (tf ? readFileSync(tf, "utf8") : process.env.TOKEN ?? "test-token").trim();
const wrong = owner.length > 1 ? owner.slice(0, -1) + (owner.at(-1) === "x" ? "y" : "x") : "wrong";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

async function call(method, path, body, token, extra = {}, full = false) {
  const h = { "user-agent": UA, ...extra };
  if (token) h.authorization = "Bearer " + token;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const buf = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, cc: r.headers.get("cache-control") ?? "", bytes: buf.length, text: new TextDecoder().decode(full ? buf : buf.subarray(0, 4000)) };
}

// a real object key, from the owner's manifest (empty if the site has no parts yet)
const man = await call("GET", `/api/manifest?site=${encodeURIComponent(site)}`, undefined, owner, {}, true);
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
  // v0.6 AI agents: aggregates like the other lists (public when public)
  ["v1 list agents", "POST", "/api/v1/list", { period: "30d", dim: "agent" }, "public"],
  ["v1 list one agent's pages", "POST", "/api/v1/list", { period: "30d", dim: "agent_page", agent: "webdriver" }, "public"],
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
  // the one-off v0.5 rewrite: a dry run changes no data (it only drains the log, as the alarm does), so it is called on production too
  ["admin rewrite (dry run)", "POST", `/api/admin/rewrite?site=${site}&dry=1`, undefined, "owner"],
  ["admin rewrite (bad drop, 400)", "POST", `/api/admin/rewrite?site=${site}&dry=1&drop_dim=nope&drop_value=x`, undefined, "owner"],
  ["unknown", "GET", "/api/nope", undefined, "owner"],
  ["event GET", "GET", "/api/event", undefined, "owner"],
  // v0.5 agent door: key info and read-token admin are owner-only (read tokens: scripts/agent-test.mjs)
  ["auth", "GET", "/api/auth", undefined, "key"], // {role} for any valid key: owner or read
  ["tokens list", "GET", "/api/tokens", undefined, "owner"],
  ["token revoke (unknown id)", "DELETE", "/api/tokens/zzzzzzzz", undefined, "owner"],
  // v0.5 N4 annotations
  ["annotations list", "GET", "/api/v1/annotations", undefined, "notes"],
  ["annotation create", "POST", "/api/v1/annotations", { date: "2026-01-01", text: "access-matrix" }, "write"],
  ["annotation update (unknown id)", "PATCH", "/api/v1/annotations/999999", { text: "x" }, "write"],
  ["annotation delete (unknown id)", "DELETE", "/api/v1/annotations/999999", undefined, "write"],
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
let ro = null, an = null, rw = null;
if ((!prod || prodAgent) && !rest.includes("--no-agent")) {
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
for (const [name, method, path, body, kind0, hdr] of R) {
  // the v0.2 D1 mode (--no-agent) has no annotations: its unknown /api routes are owner-only 404s
  const kind = rest.includes("--no-agent") && (kind0 === "notes" || kind0 === "write") ? "owner" : kind0;
  const cells = {};
  for (const [who, tok] of [["none", ""], ["wrong", wrong], ["owner", owner], ...(ro ? [["read", ro.token]] : []), ...(an ? [["annotate", an.token]] : []), ...(rw ? [["raw", rw.token]] : [])]) {
    if (prod && who === "owner" && method === "POST" && /compact|migrate/.test(path)) { cells[who] = "(not called)"; continue; }
    // side effects only once, as the owner: compaction is a no-op step, migrate fails without D1, test drop is a test server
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
    read: ro ? await cell("tools/call", ro.token, (t) => t.includes('"isError":false')) : "-", annotate: an ? await cell("tools/call", an.token, (t) => t.includes('"isError":false')) : "-",
    raw: rw ? await cell("tools/call", rw.token, (t) => t.includes('"isError":false')) : "-" });
  // annotate over MCP: read and raw tokens get read_only, an annotate token writes (a private note)
  const ann = (tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "annotate", arguments: { date: "2026-01-02", text: "access-matrix mcp" } } }, tok, { "content-type": "application/json" });
  const c2 = async (tok, want) => { if (!tok) return "-"; const r = await ann(tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  rows.push({ route: "POST /api/mcp tools/call annotate", kind: "write", none: await c2("", unauth), wrong: await c2(wrong, unauth), owner: await c2(owner, (t) => t.includes('"isError":false')),
    read: await c2(ro?.token, (t) => t.includes("read_only")), annotate: await c2(an?.token, (t) => t.includes('"isError":false') && t.includes("private")), raw: await c2(rw?.token, (t) => t.includes("read_only")) });
  // raw_export: a tool error forbidden_scope for read and annotate tokens, the recipe for raw tokens and the owner
  const rx = (tok) => call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "raw_export", arguments: { period: "7d" } } }, tok, { "content-type": "application/json" });
  const rcell = async (tok, want) => { if (tok === null) return "-"; const r = await rx(tok); const ok = r.status === 200 && want(r.text); if (!ok) fail++; return `${r.status}${ok ? "" : " !!"}`; };
  const gives = (t) => !t.includes('"isError":true') && t.includes('\\"format\\":\\"parquet\\"'); // the answer is longer than the 4 KB kept
  const forbidden = (t) => t.includes("forbidden_scope");
  rows.push({ route: "POST /api/mcp tools/call raw_export", kind: "raw", none: await rcell("", unauth), wrong: await rcell(wrong, unauth), owner: await rcell(owner, gives),
    read: await rcell(ro?.token ?? null, forbidden), annotate: await rcell(an?.token ?? null, forbidden), raw: await rcell(rw?.token ?? null, gives) });
}
// revocation is per isolate at once, elsewhere within the Worker's TOKEN_TTL_MS (60 s; src/adapters/cloudflare/agent.ts):
// on production (many isolates) revoke all three first, wait it out, then check
if (prodAgent) {
  for (const t of [an, rw, ro]) if (t) t.revoked = (await call("DELETE", `/api/tokens/${t.id}`, undefined, owner)).status;
  await new Promise((r) => setTimeout(r, 65_000));
}
const revoke = async (t) => t.revoked ?? (await call("DELETE", `/api/tokens/${t.id}`, undefined, owner)).status;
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
if (prodAgent) {
  // remove the notes this run wrote (owner and annotate token; MCP and REST)
  const l = await call("GET", "/api/v1/annotations?from=2026-01-01&to=2026-01-05", undefined, owner);
  let mine = [];
  try { mine = (JSON.parse(l.text).annotations ?? []).filter((n) => /^(access-matrix|after revoke)/.test(n.text)); } catch { fail++; }
  let del = 0;
  for (const n of mine) if ((await call("DELETE", `/api/v1/annotations/${n.id}`, undefined, owner)).status === 200) del++;
  const left = await call("GET", "/api/v1/annotations?from=2026-01-01&to=2026-01-05", undefined, owner);
  const n2 = (() => { try { return JSON.parse(left.text).annotations.length; } catch { return -1; } })();
  if (del !== mine.length || n2 !== 0) fail++;
  const tl = await call("GET", "/api/tokens", undefined, owner);
  rows.push({ route: `cleanup: ${del}/${mine.length} test notes deleted, ${n2} left; tokens list ${tl.status}`, kind: "owner", none: "-", wrong: "-", owner: "-" });
}
for (const r of rows) console.log([r.route.padEnd(70), r.kind.padEnd(6), String(r.none).padEnd(28), String(r.wrong).padEnd(28), String(r.owner).padEnd(28), String(r.read ?? "-").padEnd(28), String(r.annotate ?? "-").padEnd(28), r.raw ?? "-"].join(" "));
console.log(JSON.stringify({ public: isPublic, testMode, routes: rows.length, realObject: !!realKey, readToken: !!ro, annotateToken: !!an, rawToken: !!rw, fail }));
process.exit(fail ? 1 : 0);
