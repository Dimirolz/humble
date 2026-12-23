// Annotations (v0.5 N4): the REST routes, the rules (scope, visibility, own notes, caps), the
// overview rider and its etag, and the MCP tools, against a fresh test-mode Worker with PUBLIC_DASHBOARD=true
// (so the no-key column is the public dashboard). SITES a.test,b.test; owner key test-token. Exit 1 on any failure.
//   node scripts/notes-test.mjs http://127.0.0.1:PORT/_a [owner-token]
const [base, owner = "test-token"] = process.argv.slice(2);
let fail = 0, n = 0;
const ok = (c, what, extra) => { n++; if (!c) { fail++; console.log("FAIL", what, extra === undefined ? "" : JSON.stringify(extra).slice(0, 400)); } };
async function call(method, path, body, tok) {
  const h = { "content-type": "application/json" };
  if (tok) h.authorization = "Bearer " + tok;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch {}
  return { s: r.status, j, t };
}
const mcp = async (tok, name, args) => {
  const r = await call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, tok);
  return { err: r.j?.result?.isError, v: r.j?.result?.structuredContent, raw: r.t };
};
const NOW = Date.UTC(2026, 10, 12, 12) * 1000; // 2026-11-12 16:00 in Tbilisi
const q = `?now=${NOW}`;

// tokens: read, annotate (named "claude"), and a second annotate token
const mk = async (name, scope) => (await call("POST", "/api/tokens", { name, ...(scope ? { scope } : {}) }, owner)).j;
const ro = await mk("reader"), an = await mk("claude", "annotate"), an2 = await mk("other-agent", "annotate");
ok(ro.token.startsWith("hb_ro_") && ro.scope === "read", "read token", ro.scope);
ok(an.token.startsWith("hb_an_") && an.scope === "annotate", "annotate token", an.scope);
ok((await call("POST", "/api/tokens", { scope: "admin" }, owner)).s === 400, "unknown scope -> 400");
ok((await call("GET", "/api/auth", undefined, an.token)).j?.role === "annotate", "auth role annotate");
ok((await call("GET", "/api/tokens", undefined, owner)).j.tokens.find((t) => t.id === an.id)?.scope === "annotate", "token list shows the scope");

// create
const A = "/api/v1/annotations";
const o1 = await call("POST", A + q, { site: "a.test", date: "2026-11-10", text: "  Newsletter   sent ", url: "https://example.com/nl" }, owner);
ok(o1.s === 201 && o1.j.annotation.by === "owner" && o1.j.annotation.author === "owner" && o1.j.annotation.visibility === "private" && o1.j.annotation.text === "Newsletter sent", "owner create", o1.j);
const a1 = await call("POST", A + q, { site: "a.test", date: "2026-11-11", time: "15:10", text: "Hacker News front page" }, an.token);
ok(a1.s === 201 && a1.j.annotation.by === "agent" && a1.j.annotation.author === "claude" && a1.j.annotation.time === "15:10", "agent create", a1.j);
ok((await call("POST", A + q, { site: "a.test", date: "2026-11-11", text: "x", visibility: "public" }, an.token)).j?.code === "owner_only", "agent cannot publish");
const r1 = await call("POST", A + q, { site: "a.test", date: "2026-11-11", text: "x" }, ro.token);
ok(r1.s === 403 && r1.j.code === "read_only", "read token cannot write", r1.j);
ok((await call("POST", A + q, { site: "a.test", date: "2026-11-11", text: "x" })).s === 401, "no key cannot write");
const dup = await call("POST", A + q, { site: "a.test", date: "2026-11-11", text: "Hacker News front page" }, an.token);
ok(dup.s === 200 && dup.j.duplicate && dup.j.annotation.id === a1.j.annotation.id, "duplicate is not added", dup.j);
for (const [b, what] of [[{ date: "2026-11-11", text: "" }, "empty text"], [{ date: "2026-13-01", text: "x" }, "bad date"], [{ date: "2026-11-11", text: "x", url: "javascript:alert(1)" }, "js url"],
  [{ date: "2026-11-11", text: "x".repeat(281) }, "long text"], [{ date: "2026-11-11", text: "x", time: "25:00" }, "bad time"], [{ date: "2026-11-11", text: "x", color: "red" }, "unknown field"],
  [{ text: "x" }, "no date"], [{ date: "2028-01-01", text: "x" }, "far future"], [{ date: "2026-11-11", text: "x", visibility: "everyone" }, "bad visibility"]]) {
  const r = await call("POST", A + q, { site: "a.test", ...b }, owner);
  ok(r.s === 400 && r.j?.code === "bad_argument" && r.j.hint, "400 " + what, r.j);
}
ok((await call("POST", A + q, { site: "nope.test", date: "2026-11-11", text: "x" }, owner)).s === 400, "unknown site");
ok((await call("POST", A + q, { site: "~install", date: "2026-11-11", text: "x" }, owner)).s === 400, "install object is not a site");

// list and visibility: the public (no key) sees only public notes
let l = await call("GET", A + "?site=a.test", undefined, ro.token);
ok(l.s === 200 && l.j.annotations.length === 2, "read token lists all notes", l.j);
l = await call("GET", A + "?site=a.test");
ok(l.s === 200 && l.j.annotations.length === 0, "public sees no private notes", l.j);
const pub = await call("PATCH", `${A}/${o1.j.annotation.id}${q}&site=a.test`, { visibility: "public" }, owner);
ok(pub.s === 200 && pub.j.annotation.visibility === "public", "owner publishes", pub.j);
l = await call("GET", A + "?site=a.test");
ok(l.j.annotations.length === 1 && l.j.annotations[0].id === o1.j.annotation.id, "public sees the public note", l.j);
ok((await call("GET", A + "?site=b.test", undefined, owner)).j.annotations.length === 0, "notes stay in their site");
ok((await call("GET", A + "?site=a.test&from=2026-11-11&to=2026-11-11", undefined, owner)).j.annotations.length === 1, "list range");
ok((await call("GET", A + "?site=a.test&from=2026-11-12&to=2026-11-11", undefined, owner)).s === 400, "list bad range");

// own notes only
const nm = await call("PATCH", `${A}/${o1.j.annotation.id}${q}&site=a.test`, { text: "mine now" }, an.token);
ok(nm.s === 403 && nm.j.code === "not_yours", "agent cannot edit the owner's note", nm.j);
ok((await call("DELETE", `${A}/${a1.j.annotation.id}?site=a.test`, undefined, an2.token)).j?.code === "not_yours", "another token cannot delete");
const up = await call("PATCH", `${A}/${a1.j.annotation.id}${q}&site=a.test`, { text: "Hacker News front page: /posts/x/", url: "https://news.ycombinator.com/item?id=1" }, an.token);
ok(up.s === 200 && up.j.annotation.url === "https://news.ycombinator.com/item?id=1", "agent edits its own", up.j);
const clr = await call("PATCH", `${A}/${a1.j.annotation.id}${q}&site=a.test`, { url: null, time: null }, an.token);
ok(clr.s === 200 && !("url" in clr.j.annotation) && !("time" in clr.j.annotation), "null clears url/time", clr.j);
ok((await call("PATCH", `${A}/${a1.j.annotation.id}${q}&site=a.test`, {}, an.token)).s === 400, "empty patch");
ok((await call("PATCH", `${A}/999999${q}&site=a.test`, { text: "x" }, owner)).s === 404, "unknown id 404");

// the overview carries the period's notes; a note edit changes the etag; public and key copies differ
const ov = (tok, have = null) => call("POST", "/api/v1/overview", { site: "a.test", period: "7d", filters: [], have, now: NOW }, tok);
const k1 = await ov(owner);
ok(k1.s === 200 && k1.j.annotations?.length === 2 && k1.j.config.can_annotate && k1.j.config.can_publish, "owner overview: notes + can_annotate/publish", { a: k1.j.annotations, c: k1.j.config });
const p1 = await ov("");
ok(p1.s === 200 && p1.j.annotations?.length === 1 && !p1.j.config.can_annotate, "public overview: public notes only", { a: p1.j.annotations, c: p1.j.config });
ok(p1.j.etag !== k1.j.etag, "public and key etags differ", [p1.j.etag, k1.j.etag]);
ok((await ov("", k1.j.etag)).j.same !== true, "a key copy's etag never answers same to the public");
ok((await ov(owner, k1.j.etag)).j.same === true, "same etag -> same");
const ra = await ov(ro.token);
ok(ra.j.annotations?.length === 2 && !ra.j.config.can_annotate, "read token overview: all notes, cannot annotate", ra.j.config);
const aa = await ov(an.token);
ok(aa.j.config.can_annotate && !aa.j.config.can_publish, "annotate token: can_annotate, not can_publish", aa.j.config);
await call("PATCH", `${A}/${o1.j.annotation.id}${q}&site=a.test`, { text: "Newsletter #12 sent" }, owner);
const k2 = await ov(owner, k1.j.etag);
ok(k2.j.same !== true && k2.j.etag !== k1.j.etag && k2.j.annotations.some((x) => x.text === "Newsletter #12 sent"), "edit -> new etag and text", k2.j.etag);
const old = await call("POST", "/api/v1/overview", { site: "a.test", period: "custom", from: "2026-10-01", to: "2026-10-31", filters: [], now: NOW }, owner);
ok(old.j.annotations?.length === 0, "notes outside the period are not sent");

// MCP
const tl = await call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, "");
const names = tl.j.result.tools.map((t) => t.name);
ok(names.includes("annotate") && names.includes("annotations") && names.includes("overview"), "tools/list", names);
let m = await mcp(ro.token, "annotate", { site: "a.test", date: "2026-11-12", text: "x" });
ok(m.err && m.v.error.code === "read_only" && /scope annotate/.test(m.v.error.hint), "mcp read token: read_only", m.v);
m = await mcp(an.token, "annotations", { site: "a.test", from: "2026-11-01", to: "2026-11-12" });
ok(!m.err && m.v.annotations.length === 2, "mcp annotations", m.v);
m = await mcp(an.token, "annotate", { site: "a.test", date: "2026-11-09", text: "Changed the title of /posts/x/" });
ok(!m.err && m.v.created && m.v.annotation.by === "agent" && m.v.annotation.author === "claude", "mcp annotate create", m.v);
const mid = m.v.annotation.id;
m = await mcp(an.token, "annotate", { site: "a.test", action: "update", id: mid, text: "Retitled /posts/x/" });
ok(!m.err && m.v.annotation.text === "Retitled /posts/x/", "mcp annotate update", m.v);
m = await mcp(an.token, "annotate", { site: "a.test", action: "delete", id: o1.j.annotation.id });
ok(m.err && m.v.error.code === "not_yours", "mcp cannot delete the owner's note", m.v);
m = await mcp(an.token, "annotate", { site: "a.test", action: "delete", id: mid });
ok(!m.err && m.v.deleted, "mcp annotate delete", m.v);
m = await mcp(an.token, "annotate", { site: "a.test", action: "update", text: "x" });
ok(m.err && m.v.error.code === "bad_argument", "mcp update without id", m.v);
m = await mcp(owner, "annotate", { site: "a.test", date: "2026-11-08", text: "via the owner key" });
ok(!m.err && m.v.annotation.by === "agent" && m.v.annotation.author === "agent", "mcp with the owner key writes as an agent", m.v);
m = await mcp(an.token, "overview", { site: "a.test", from: "2026-11-05", to: "2026-11-12" });
ok(!m.err && m.v.annotations?.length >= 2, "mcp overview lists the period's notes", m.v?.annotations);

// the per-day cap
let last = null;
for (let i = 0; i < 11; i++) last = await call("POST", A + q, { site: "b.test", date: "2026-11-01", text: "note " + i }, owner);
ok(last.s === 429 && last.j.code === "too_many", "10 notes per day", last.j);

// a revoked annotate token stops writing
await call("DELETE", `/api/tokens/${an2.id}`, undefined, owner);
ok((await call("POST", A + q, { site: "a.test", date: "2026-11-11", text: "late" }, an2.token)).s === 401, "revoked token cannot write");
console.log(JSON.stringify({ checks: n, fail }));
process.exit(fail ? 1 : 0);
