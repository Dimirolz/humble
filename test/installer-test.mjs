// The installer's agent token (the default scope is `annotate`). Runs the real CLI with --local in a
// fresh blog folder (throwaway CLAUDE_CONFIG_DIR, --agent none), then checks with the token from the init JSON:
// it may write private notes and edit only its own, cannot publish, cannot read raw, is kept on a re-run, and a
// read-scope token left in keys.json (an install from before the switch) is rotated and revoked. Exit 1 on any failure.
//   node test/installer-test.mjs WORKDIR [PORT] [CLI]   (CLI default: cli/humble.mjs next to this script)
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [work, port = "8831", cliArg] = process.argv.slice(2);
const cli = resolve(cliArg ?? join(here, "../cli/humble.mjs"));
let fail = 0, n = 0;
const ok = (c, what, extra) => { n++; console.log(c ? "ok  " : "FAIL", what, c || extra === undefined ? "" : JSON.stringify(extra).slice(0, 400)); if (!c) fail++; };

const blog = join(work, "blog");
rmSync(work, { recursive: true, force: true });
mkdirSync(blog, { recursive: true });
writeFileSync(join(blog, "index.html"), "<!doctype html>\n<html>\n  <head>\n    <title>Blog</title>\n  </head>\n  <body>Hi</body>\n</html>\n");
const env = { ...process.env, CLAUDE_CONFIG_DIR: join(work, "claude"), WRANGLER_SEND_METRICS: "false" };
const humble = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: blog, env, encoding: "utf8", timeout: 240_000 });
  let j = null;
  try { j = JSON.parse(r.stdout); } catch {}
  return { code: r.status, j, out: r.stdout, err: r.stderr };
};
const keysFile = join(blog, ".humble/keys.json");
const keys = () => JSON.parse(readFileSync(keysFile, "utf8"));

let base = `http://127.0.0.1:${port}/_a`;
async function call(method, path, body, tok) {
  const h = { "content-type": "application/json", connection: "close" }; // humble() blocks this process, so a kept socket may be dead by the next call
  if (tok) h.authorization = "Bearer " + tok;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch {}
  return { s: r.status, j, t };
}
const mcp = async (tok, name, args) => {
  const r = await call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, tok);
  let v = r.j?.result?.isError ? null : r.j?.result?.structuredContent;
  if (!v) try { v = JSON.parse(r.j?.result?.content?.[0]?.text ?? ""); } catch {} // errors carry their JSON as text
  return { err: r.j?.result?.isError, v, raw: r.t };
};

try {
  // ---- install from scratch
  const i1 = humble("init", "--local", "--site", "blog.test", "--yes", "--patch", "index.html", "--agent", "none", "--no-wait", "--port", port);
  ok(i1.code === 0 && i1.j?.ok, "init --local exits 0", { code: i1.code, err: i1.err.slice(-400) });
  const tok = i1.j?.mcp?.read_token ?? "";
  const owner = keys().owner;
  ok(i1.j?.mcp?.token_scope === "annotate", "init JSON: mcp.token_scope = annotate", i1.j?.mcp?.token_scope);
  ok(/^hb_an_[a-z0-9]{8}_/.test(tok), "the agent token has the annotate prefix", tok.slice(0, 7));
  ok(keys().read?.token === tok, "keys.json read = the agent token");
  ok(Object.values(i1.j?.mcp?.commands ?? {}).every((c) => c.includes(tok)), "the agent commands carry it");
  ok(i1.j?.sites?.[0]?.patched?.result === "patched", "snippet patched", i1.j?.sites);
  if (i1.j?.mcp?.url) base = i1.j.mcp.url.replace(/\/api\/mcp$/, "");

  // ---- Cloudflare's stored logs and traces stay off: they would keep every reader's IP address
  const conf = (f) => JSON.parse(readFileSync(f, "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/,\s*\/\/.*$/gm, ",").replace(/"\s*\/\/.*$/gm, '"')).observability;
  const OFF = '{"enabled":false,"logs":{"enabled":false,"invocation_logs":false},"traces":{"enabled":false}}';
  for (const f of [join(blog, ".humble/worker/wrangler.jsonc"), join(here, "../wrangler.jsonc")]) ok(JSON.stringify(conf(f)) === OFF, "logs and traces off in " + (f.startsWith(blog) ? "the generated config" : "the repo's config"), conf(f));

  // ---- what the token may do
  const au = await call("GET", "/api/auth", undefined, tok);
  ok(au.s === 200 && au.j?.role === "annotate", "auth role annotate", au.j);
  const tl = await call("GET", "/api/tokens", undefined, owner);
  ok(tl.j?.tokens?.filter((t) => !t.revoked).length === 1 && tl.j.tokens.find((t) => !t.revoked)?.scope === "annotate" && tl.j.tokens[0].name === "agent", "one live token, scope annotate, named agent", tl.j);
  const cfg = await call("POST", "/api/v1/config", { site: "blog.test" }, tok);
  const cfgGet = cfg.s === 200 ? cfg : await call("GET", "/api/v1/config?site=blog.test", undefined, tok);
  ok(cfgGet.s === 200, "aggregates: config 200", cfgGet.t.slice(0, 200));
  const sites = await mcp(tok, "sites", {});
  ok(sites.err === false && sites.v?.sites?.length === 1, "MCP sites", sites.raw.slice(0, 300));
  const ov = await mcp(tok, "overview", { period: "7d" });
  ok(ov.err === false, "MCP overview", ov.raw.slice(0, 300));
  const today = sites.v?.sites?.[0]?.today ?? sites.v?.today;
  const a = await mcp(tok, "annotate", { date: today, text: "Installer test: agent note" });
  ok(a.err === false && a.v?.annotation?.visibility === "private" && a.v?.annotation?.by === "agent" && a.v?.annotation?.author === "agent", "MCP annotate: private, by the agent", a.raw.slice(0, 400));
  const aid = a.v?.annotation?.id;
  const ed = await mcp(tok, "annotate", { action: "update", id: aid, date: today, text: "Installer test: edited" });
  ok(ed.err === false && ed.v?.annotation?.text === "Installer test: edited", "MCP annotate: edits its own", ed.raw.slice(0, 300));
  const A = "/api/v1/annotations";
  const pubTry = await call("POST", A, { site: "blog.test", date: today, text: "x", visibility: "public" }, tok);
  ok(pubTry.j?.code === "owner_only", "cannot create a public note", pubTry.j);
  const pubPatch = await call("PATCH", `${A}/${aid}?site=blog.test`, { visibility: "public" }, tok);
  ok(pubPatch.j?.code === "owner_only", "cannot publish its own note", pubPatch.j);
  const on = await call("POST", A, { site: "blog.test", date: today, text: "Owner note" }, owner);
  ok(on.s === 201, "owner writes a note", on.j);
  const nm = await call("PATCH", `${A}/${on.j?.annotation?.id}?site=blog.test`, { text: "mine" }, tok);
  ok(nm.s === 403 && nm.j?.code === "not_yours", "cannot edit the owner's note", nm.j);
  const nd = await call("DELETE", `${A}/${on.j?.annotation?.id}?site=blog.test`, undefined, tok);
  ok(nd.s === 403 && nd.j?.code === "not_yours", "cannot delete the owner's note", nd.j);
  const op = await call("PATCH", `${A}/${aid}?site=blog.test`, { visibility: "public" }, owner);
  ok(op.s === 200 && op.j?.annotation?.visibility === "public", "the owner publishes the agent's note", op.j);
  // raw: never
  const rx = await mcp(tok, "raw_export", { period: "7d" });
  ok(rx.err === true && rx.v?.code === "forbidden_scope", "raw_export -> forbidden_scope", rx.raw.slice(0, 300));
  for (const p of ["/api/v1/raw/blog.test/2026-01-01.parquet", "/api/v1/raw/blog.test/2026-01-01.ndjson.gz", "/api/v1/export?site=blog.test&day=2026-01-01"]) {
    const r = await call("GET", p, undefined, tok);
    ok(r.s === 401 || r.s === 403, `raw denied: ${p}`, { s: r.s, t: r.t.slice(0, 200) });
  }
  const tm = await call("POST", "/api/tokens", { name: "x" }, tok);
  ok(tm.s === 401 || tm.s === 403, "cannot manage tokens", tm.s);

  // ---- re-run keeps the token
  const i2 = humble("init", "--local", "--yes", "--agent", "none", "--no-wait");
  ok(i2.code === 0 && i2.j?.mcp?.read_token === tok && i2.j?.mcp?.token_scope === "annotate", "re-run keeps the agent token", { code: i2.code, err: i2.err.slice(-300) });

  // ---- an install from before the switch: a read token in keys.json is rotated to annotate and revoked
  const old = await call("POST", "/api/tokens", { name: "agent", scope: "read" }, owner);
  ok(old.s === 201 && old.j?.scope === "read", "owner makes a read token (pre-switch install)", old.j);
  await call("DELETE", `/api/tokens/${keys().read.id}`, undefined, owner);
  writeFileSync(keysFile, JSON.stringify({ ...keys(), read: { id: old.j.id, token: old.j.token, created: old.j.created } }, null, 2));
  const i3 = humble("connect", "--print");
  const nt = i3.j?.mcp?.commands?.claude_code?.match(/Bearer (\S+?)"/)?.[1] ?? "";
  ok(i3.code === 0 && i3.j?.mcp?.token_scope === "annotate" && keys().read.token !== old.j.token && /^hb_an_/.test(keys().read.token) && nt === keys().read.token,
    "connect rotates a read-scope agent token to annotate", { code: i3.code, j: i3.j?.mcp?.token_scope, err: i3.err.slice(-300) });
  ok((await call("GET", "/api/auth", undefined, keys().read.token)).j?.role === "annotate", "the new token is annotate");
  const oa = await call("GET", "/api/auth", undefined, old.j.token);
  ok(oa.s === 401, "the old read token is revoked", oa.s);
  const live = (await call("GET", "/api/tokens", undefined, owner)).j?.tokens?.filter((t) => !t.revoked) ?? [];
  ok(live.length === 1 && live[0].scope === "annotate", "one live agent token after rotation", live);
} finally {
  const s = humble("stop");
  console.log("stop:", s.code);
}
console.log(`${n - fail}/${n} ok`);
process.exit(fail ? 1 : 0);
