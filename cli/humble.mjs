#!/usr/bin/env node
// humble: install and run cookieless analytics in your own Cloudflare account (npm: humble-analytics).
// The contract this implements: docs/INSTALL.md. Every command is idempotent, works without questions
// with --yes, and prints one JSON object with --json (progress goes to stderr then). Exit codes:
//   0 ok, 2 bad arguments or a question needs an answer (the JSON says which flag), 3 a prerequisite is missing
//   (e.g. not logged in to Cloudflare), 4 a step failed, 5 timed out waiting for the first view.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version;
// packed: runtime/ next to this file (cli/pack.mjs); in a checkout: the repo root one level up
const RUNTIME = existsSync(join(HERE, "runtime/src")) ? join(HERE, "runtime") : join(HERE, "..");
// how the owner runs this file again. The texts below say `npx humble-analytics`, which is right only for the npm package;
// from a clone it is the path of this file
const SELF = /[\\/]node_modules[\\/]/.test(HERE) ? "npx humble-analytics" : `node ${/\s/.test(HERE) ? JSON.stringify(join(HERE, "humble.mjs")) : join(HERE, "humble.mjs")}`;
const self = (s) => s.replace(/npx humble-analytics(@latest)?(?![\w-])/g, () => SELF);
const json = (o) => JSON.stringify(o, (k, v) => (typeof v === "string" ? self(v) : v), 1) + "\n";
const CONFIG = "humble.json";
const STATE = ".humble";

// ------------------------------------------------------------------------------------------- args

const BOOL = new Set(["json", "yes", "local", "deploy", "public", "no-patch", "no-wait", "print", "dry-run", "help", "outbound", "files", "no-outbound", "no-files", "raw", "replace"]);
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
const pos = [];
const flags = {};
for (let i = cmd === "help" && argv[0] !== "help" ? 0 : 1; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) { pos.push(a); continue; }
  const [k, v] = a.slice(2).split("=", 2);
  const val = v !== undefined ? v : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && !BOOL.has(k) ? argv[++i] : true;
  // --patch may repeat (one file per page of a plain-HTML site); every other flag keeps its last value
  if (k === "patch" && typeof val === "string") flags.patches = [...(flags.patches ?? []), val];
  flags[k] = val;
}
const JSON_OUT = !!flags.json;
const YES = !!flags.yes || JSON_OUT;
const INTERACTIVE = !YES && process.stdin.isTTY && process.stdout.isTTY;
const DIR = resolve(String(flags.dir ?? "."));

const result = { ok: false, command: cmd, version: VERSION };
const say = (s = "") => (JSON_OUT ? process.stderr : process.stdout).write(self(s) + "\n");
const step = (s) => say(`  ${s}`);
const done = (s) => say(`✓ ${s}`);
const warn = (s) => say(`! ${s}`);

class Exit extends Error {
  constructor(code, err) { super(err.message); this.exitCode = code; this.err = err; }
}
/** stop with a structured error: {code, message, hint, valid_values?} */
const fail = (exit, code, message, hint, valid_values) => { throw new Exit(exit, { code, message, hint, ...(valid_values ? { valid_values } : {}) }); };

// ------------------------------------------------------------------------------------- small utils

function readJson(p, d = null) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; }
}
function writeJson(p, v, mode) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(v, null, 2) + "\n", mode ? { mode } : undefined);
  if (mode) chmodSync(p, mode);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (n) => randomBytes(n).toString("base64url");
function normHost(s) {
  const h = String(s).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(h) || !h.includes(".") && h !== "localhost")
    fail(2, "bad_site", `${JSON.stringify(s)} is not a hostname.`, "Pass the blog's hostname, e.g. --site blog.example.com (no path).");
  return h;
}
function validTz(tz) {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}
async function ask(q, def) {
  if (!INTERACTIVE) return def;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(q + (def ? ` [${def}] ` : " "))).trim();
    return a || def;
  } finally { rl.close(); }
}
async function confirm(q, def = true) {
  if (!INTERACTIVE) return def;
  const a = (await ask(q + (def ? " (Y/n)" : " (y/N)"), "")).toLowerCase();
  return a ? a.startsWith("y") : def;
}

// --------------------------------------------------------------------------------------- wrangler

function wranglerBin() {
  // the package exports only "." and package.json: find the package, then its bin
  for (const from of [import.meta.url, join(RUNTIME, "package.json")])
    try { return join(dirname(createRequire(from).resolve("wrangler/package.json")), "bin/wrangler.js"); } catch {}
  fail(3, "wrangler_missing", "wrangler is not installed next to humble.", "Run `npm ci` in the folder with humble's code.");
}
/** runs wrangler and returns {status, out}; stdio "inherit" for the interactive login */
function wrangler(args, { cwd = DIR, inherit = false, env = {} } = {}) {
  const r = spawnSync(process.execPath, [wranglerBin(), ...args], { cwd, stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...env }, encoding: "utf8", maxBuffer: 64 << 20 });
  return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? ""), stdout: r.stdout ?? "" };
}

// ----------------------------------------------------------------------------------------- state

function loadConfig() {
  const c = readJson(join(DIR, CONFIG));
  if (c && c.version !== 1) fail(2, "bad_config", `${CONFIG} has version ${c.version}; this humble understands 1.`, "Update humble first (docs/INSTALL.md, Update).");
  return c;
}
function saveConfig(c) {
  writeJson(join(DIR, CONFIG), c);
}
function stateDir() {
  const s = join(DIR, STATE);
  mkdirSync(s, { recursive: true });
  if (!existsSync(join(s, ".gitignore"))) writeFileSync(join(s, ".gitignore"), "# keys and build output: never commit\n*\n");
  return s;
}
const keysPath = () => join(stateDir(), "keys.json");
function loadKeys() {
  return readJson(keysPath(), {});
}
function saveKeys(k) {
  writeJson(keysPath(), k, 0o600);
}

/** where the API of an install answers (every URL ends with /_a/) */
function baseFor(c, site) {
  if (c.mode === "local") return `http://localhost:${c.local.port}/_a/`;
  const s = c.sites.find((x) => x.site === site) ?? c.sites[0];
  if (s.route === "zone") return `https://${s.site}/_a/`;
  if (!c.cloudflare?.workers_dev) return null;
  return `${c.cloudflare.workers_dev.replace(/\/$/, "")}/_a/`;
}
/** the API base any site can be asked through (the first site's) */
const apiBase = (c) => baseFor(c, c.sites[0].site);
function dashboardUrl(c, site, key) {
  const b = baseFor(c, site);
  if (!b) return null;
  const u = new URL(b);
  if (u.hostname !== site) u.searchParams.set("site", site);
  return u.href + (key ? `#token=${key}` : "");
}
function snippetFor(c, site) {
  const b = baseFor(c, site);
  const src = new URL(b).hostname === site ? "/_a/script.js" : b + "script.js";
  const s = c.sites.find((x) => x.site === site) ?? {};
  // opt-ins: outbound-link clicks and file downloads load tracker/links.js (455 B gz); each click is one more request
  const opt = (s.outbound ? " data-outbound" : "") + (s.files ? " data-files" : "");
  return `<script defer src="${src}" data-site="${site}"${opt}${c.mode === "local" ? " data-allow-local" : ""}></script>`;
}
/** --outbound / --files (and --no-…) change a site's snippet opt-ins; kept in humble.json */
function applyOptIns(entry) {
  if (!entry) return;
  for (const [flag, key] of [["outbound", "outbound"], ["files", "files"]]) {
    if (flags[flag]) entry[key] = true;
    if (flags["no-" + flag]) delete entry[key];
  }
}

async function api(c, path, { key, method = "GET", body, site } = {}) {
  const u = new URL("api/" + path, apiBase(c));
  if (site) u.searchParams.set("site", site);
  const r = await fetch(u, { method, headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}

// -------------------------------------------------------------------------------------- the steps

function prereqs() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) fail(3, "node_too_old", `Node ${process.versions.node}; humble needs Node 22.19 or newer (wrangler does).`, "Install the current Node (https://nodejs.org).");
}

/** Cloudflare login through wrangler's own (OAuth in the browser) or CLOUDFLARE_API_TOKEN; returns {account_id, email} */
async function login(c) {
  let w = wrangler(["whoami", "--json"]);
  let who = readJson0(w.out);
  if (w.status !== 0 || !who?.loggedIn) {
    if (!INTERACTIVE) fail(3, "login_required", "Not logged in to Cloudflare.", "Run `npx wrangler login` once (it opens a browser), or set CLOUDFLARE_API_TOKEN (a token with Workers Scripts:Edit, Workers Routes:Edit, Zone:Read) and CLOUDFLARE_ACCOUNT_ID, then re-run.");
    say("Opening Cloudflare in your browser to log in (wrangler login)…");
    const l = wrangler(["login"], { inherit: true });
    if (l.status !== 0) fail(3, "login_failed", "wrangler login did not finish.", "Run `npx wrangler login` yourself, then re-run this command.");
    w = wrangler(["whoami", "--json"]);
    who = readJson0(w.out);
    if (!who?.loggedIn) fail(3, "login_failed", "Still not logged in after wrangler login.", "Run `npx wrangler whoami` to see why.");
  }
  const accounts = (who.accounts ?? []).map((a) => ({ id: a.id, name: a.name }));
  let account = process.env.CLOUDFLARE_ACCOUNT_ID ?? flags.account ?? c.cloudflare?.account_id;
  if (!account) {
    if (accounts.length === 1) account = accounts[0].id;
    else if (INTERACTIVE && accounts.length > 1) {
      say("Your Cloudflare accounts:");
      accounts.forEach((a, i) => say(`  ${i + 1}. ${a.name} (${a.id})`));
      const n = +(await ask("Install into which one?", "1"));
      account = accounts[n - 1]?.id;
    }
    if (!account) fail(2, "account_required", "Several Cloudflare accounts; say which.", "Pass --account <id>.", accounts.map((a) => a.id));
  }
  return { account_id: account, email: who.email ?? null };
}
function readJson0(s) {
  const i = s.indexOf("{");
  try { return JSON.parse(s.slice(i)); } catch { return null; }
}

/** the zone that holds this hostname on the account, if any (Zone:Read through wrangler's own token) */
async function findZone(host, account) {
  const t = wrangler(["auth", "token", "--json"]);
  const tok = readJson0(t.out);
  const token = process.env.CLOUDFLARE_API_TOKEN ?? tok?.token ?? tok?.value;
  if (!token) return { zone: null, why: "no token to look zones up with" };
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(name)}&account.id=${account}`, { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      const z = j?.result?.[0];
      if (z) return { zone: z.name, status: z.status };
    } catch (e) {
      return { zone: null, why: String(e.message ?? e) };
    }
  }
  return { zone: null, why: "no zone on this account holds " + host };
}

// ---- whose Worker is it? A deploy replaces whatever has the name, so the first one from a folder looks first.

/** the Workers this folder deployed: [{name, account_id, state}] in .humble (it goes with the keys, not with git).
 *  "new": the name was free and an upload started; "replacing": an upload over somebody's Worker started (not yet ours);
 *  "deployed": done */
const workersPath = () => join(stateDir(), "workers.json");
/** `old`: humble.json as it was. An install from before workers.json is known by its address there and its deploy log
 *  here. Without the owner key nothing counts: a new key would lock the owner out (a clone of the blog's repo) */
function ownWorkers(old, keys) {
  if (!keys.owner) return [];
  const { account_id, workers_dev } = old?.cloudflare ?? {};
  return readJson(workersPath()) ?? (account_id && workers_dev && existsSync(join(stateDir(), "deploy.log")) ? [{ name: old.name, account_id, state: "deployed" }] : []);
}
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
/** the last deploy's log says that the Worker's code was uploaded (a later step may still have failed) */
const uploaded = (name) => plain(readFileSyncSafe(join(stateDir(), "deploy.log")) ?? "").split("\n").some((l) => l.trim().startsWith(`Uploaded ${name} (`));
/** asks Cloudflare about a Worker name: {state: "missing"} | {state: "exists", last} | {state: "unclear", why} */
function lookUpWorker(name, account) {
  const d = join(stateDir(), "check"); // its own config: the blog may have a wrangler config of its own
  writeJson(join(d, "wrangler.json"), { name, account_id: account });
  const r = wrangler(["deployments", "list", "--name", name, "--json"], { cwd: d, env: { CLOUDFLARE_ACCOUNT_ID: account } });
  rmSync(d, { recursive: true, force: true });
  const out = plain(r.out);
  if (r.status === 0) {
    let list = null;
    try { list = JSON.parse(r.stdout); } catch {}
    if (Array.isArray(list)) return { state: "exists", last: list.map((x) => String(x?.created_on ?? "")).sort().at(-1)?.slice(0, 10) || null };
  } else if (/\[code: 10007\]/.test(out)) return { state: "missing" };
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  return { state: "unclear", why: (lines.find((l) => /\[code: \d+\]/.test(l)) ?? lines.find((l) => /error|failed/i.test(l)) ?? lines[0] ?? `wrangler exited with ${r.status} and said nothing`).slice(0, 300) };
}
/** stops unless the name is free or the owner agrees to replace what is there; returns the state for workers.json */
async function mayDeploy(c, own) {
  const { name } = c, account = c.cloudflare.account_id;
  if (own.some((w) => w.name === name && w.account_id === account && w.state !== "replacing")) return "deployed";
  if (flags.replace === true || flags.replace === "true") return "replacing";
  const w = lookUpWorker(name, account);
  if (w.state === "missing") return "new";
  if (w.state === "unclear")
    fail(4, "worker_check_failed", `Could not find out whether your account already has a Worker named ${name}: ${w.why}`, "Nothing was uploaded. Check the connection and that you may read Workers on this account, then re-run. (--replace skips this check.)");
  const there = `Your Cloudflare account already has a Worker named ${name}${w.last ? `, last deployed on ${w.last}` : ""}, and it was not deployed from this folder.`;
  const lost = "Replacing it removes its code. If it is an earlier humble install, its numbers stay, but its owner key stops working.";
  if (INTERACTIVE) { warn(there); step(lost); if (await confirm(`Replace ${name}?`, false)) return "replacing"; }
  fail(2, "worker_exists", INTERACTIVE ? `Stopped: ${name} was not replaced.` : there,
    `Nothing was uploaded. Choose: --name another-name for a second Worker; or, if it is your earlier humble install, run this in its folder (the one with .humble/keys.json); or --replace to overwrite it. ${INTERACTIVE ? "" : lost}`.trim());
}

/** copies the runtime (Worker source, core wasm, dashboard, tracker, agent docs) into .humble/worker and writes its wrangler.jsonc */
function stage(c, keys) {
  const w = join(stateDir(), "worker");
  if (!existsSync(join(RUNTIME, "public/_a/index.html"))) {
    // a checkout without a dashboard build: build it once (needs dashboard/node_modules)
    step("building the dashboard (first run from a checkout)…");
    const r = spawnSync(process.execPath, [join(RUNTIME, "scripts/build-dashboard.mjs")], { cwd: RUNTIME, encoding: "utf8" });
    if (r.status !== 0) fail(4, "build_failed", "The dashboard build failed.", "In the checkout: `npm ci`, then `npm run build` to see the error.", undefined);
  }
  rmSync(join(w, "src"), { recursive: true, force: true });
  rmSync(join(w, "public"), { recursive: true, force: true });
  cpSync(join(RUNTIME, "src"), join(w, "src"), { recursive: true });
  mkdirSync(join(w, "core"), { recursive: true });
  cpSync(join(RUNTIME, "core/hbcore.wasm"), join(w, "core/hbcore.wasm"));
  cpSync(join(RUNTIME, "public"), join(w, "public"), { recursive: true });
  for (const [from, to] of [["agent/llms.txt", "public/_a/llms.txt"], ["agent/skill/SKILL.md", "public/_a/skill.md"]])
    if (existsSync(join(RUNTIME, from))) cpSync(join(RUNTIME, from), join(w, to));
  const zoneRoutes = c.mode === "local" ? [] : c.sites.filter((s) => s.route === "zone").map((s) => ({ pattern: `${s.site}/_a/*`, zone_name: s.zone }));
  const cfg = {
    $schema: "https://unpkg.com/wrangler/config-schema.json",
    name: c.name,
    main: "src/adapters/cloudflare/worker.ts",
    compatibility_date: "2026-11-01",
    ...(c.cloudflare?.account_id && c.mode !== "local" ? { account_id: c.cloudflare.account_id } : {}),
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: ["/_a/api/*", "/api/*"] },
    durable_objects: { bindings: [{ name: "SITELOG", class_name: "SiteLogDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SiteLogDO"] }],
    routes: zoneRoutes,
    workers_dev: true,
    preview_urls: false,
    triggers: { crons: [] },
    vars: { FLUSH_MS: "1000", SITES: c.sites.map((s) => s.site).join(","), TZ: c.tz, PUBLIC_DASHBOARD: c.public ? "true" : "false", PREFIX: "/_a", PART_EVENTS: "2000", PART_AGE_MIN: "15", MERGE_EVENTS: "8000",
      // the trial's "visitor network" is this machine's own: in a cloud (Codespaces, CI) every visit would be dropped as a bot
      ...(c.mode === "local" ? { BOT_ASN: "off" } : {}) },
    rules: [{ type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: true }],
    // off on purpose: Workers Logs keeps every request's headers, the reader's IP address among them
    observability: { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } },
  };
  writeFileSync(join(w, "wrangler.jsonc"), self("// generated by `humble` from ../../humble.json: edit that file and re-run `npx humble-analytics init`\n") + JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(w, ".dev.vars"), `DASHBOARD_TOKEN=${keys.owner}\n`, { mode: 0o600 });
  return w;
}

/** cloud: wrangler deploy with the owner key as a secret in the same version; returns the workers.dev URL */
function deployCloud(c, keys, w) {
  const sec = join(w, ".secrets.json");
  writeFileSync(sec, JSON.stringify({ DASHBOARD_TOKEN: keys.owner }), { mode: 0o600 });
  try {
    const args = ["deploy", "--secrets-file", sec, ...(flags["dry-run"] ? ["--dry-run", "--outdir", join(w, "dist")] : [])];
    const r = wrangler(args, { cwd: w });
    writeFileSync(join(stateDir(), flags["dry-run"] ? "dry-run.log" : "deploy.log"), r.out);
    if (r.status !== 0) {
      const z = /zone|route/i.test(r.out) && c.sites.some((s) => s.route === "zone");
      fail(4, "deploy_failed", "wrangler deploy failed: " + (plain(r.out).split("\n").filter((l) => /error|✘/i.test(l)).slice(0, 3).join(" ").slice(0, 400) || `see .humble/${flags["dry-run"] ? "dry-run.log" : "deploy.log"}`),
        z ? "The zone route was refused: re-run with --route workers-dev, or check that no other Worker has this route and that the hostname is proxied (orange cloud) in Cloudflare DNS." : "Read the log in .humble; re-running is safe.");
    }
    const m = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(r.out);
    return m ? m[0] : c.cloudflare?.workers_dev ?? null;
  } finally { rmSync(sec, { force: true }); }
}

/** local: wrangler dev in the background (state in .humble/state survives re-runs); returns once /api/health answers */
async function runLocal(c, w) {
  const s = stateDir(), pidf = join(s, "dev.pid");
  if (stopLocal()) await sleep(1500);
  try {
    await fetch(`http://127.0.0.1:${c.local.port}/`, { signal: AbortSignal.timeout(1500) });
    fail(4, "port_busy", `Something else answers on port ${c.local.port}.`, "Stop it, or pass --port N.");
  } catch (e) { if (e instanceof Exit) throw e; }
  const log = openSync(join(s, "dev.log"), "w");
  const p = spawn(process.execPath, [wranglerBin(), "dev", "--local", "--port", String(c.local.port), "--ip", "127.0.0.1", "--persist-to", join(s, "state"), "--show-interactive-dev-session=false"],
    { cwd: w, detached: true, stdio: ["ignore", log, log], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  p.unref();
  writeFileSync(pidf, String(p.pid));
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    try {
      const r = await fetch(`http://127.0.0.1:${c.local.port}/_a/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
    } catch {}
    if (p.exitCode !== null) break;
  }
  fail(4, "local_failed", "wrangler dev did not come up.", `Read ${relative(DIR, join(s, "dev.log"))}; is port ${c.local.port} free? (--port N)`);
}
function stopLocal() {
  const pidf = join(DIR, STATE, "dev.pid");
  const pid = +(readFileSyncSafe(pidf) ?? 0);
  if (pid) {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
    rmSync(pidf, { force: true });
    return true;
  }
  return false;
}
function readFileSyncSafe(p) {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

async function waitHealthy(c) {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await api(c, "health");
      if (r.status === 200) return;
    } catch {}
    await sleep(2000);
  }
  fail(4, "not_reachable", `The Worker does not answer at ${apiBase(c)}api/health.`, "A new zone route can take a minute; re-run `npx humble-analytics status`.");
}

/** The scope of the token the installer makes for the agent (keys.json `read`, registered with Claude Code).
 *  "annotate" (the default since 2026-11-30): aggregates + private notes on the chart, changing only its own; only the
 *  owner publishes. "read": aggregates only. */
const AGENT_SCOPE = "annotate";
/** how the printed text names the agent's key */
const AGENT_KEY = AGENT_SCOPE === "read" ? "read-only" : "read + private notes";

/** the agent's token: kept if it still works with AGENT_SCOPE, else a new one */
async function ensureReadToken(c, keys) {
  if (keys.read?.token) {
    const r = await api(c, "auth", { key: keys.read.token });
    if (r.status === 200 && r.json?.role === AGENT_SCOPE) return false;
    // live but with another scope (AGENT_SCOPE was switched): replace it, so one agent token stays live
    if (r.status === 200 && keys.read.id) await api(c, `tokens/${keys.read.id}`, { key: keys.owner, method: "DELETE" });
  }
  const r = await api(c, "tokens", { key: keys.owner, method: "POST", body: { name: "agent", scope: AGENT_SCOPE } });
  if (r.status !== 201) fail(4, "token_failed", `Could not create the agent token (HTTP ${r.status}): ${r.text.slice(0, 200)}`, "Check that the owner key in .humble/keys.json matches the deployed DASHBOARD_TOKEN; re-run init.");
  keys.read = { id: r.json.id, token: r.json.token, created: r.json.created };
  saveKeys(keys);
  return true;
}

// ----------------------------------------------------------------------------------- the snippet

const SKIP = new Set(["node_modules", ".git", STATE, "dist", "build", ".next", ".astro", "public", "_site", "vendor", ".cache", "out"]);
/** layout files with a </head>, best guesses first */
function headCandidates(root = DIR, depth = 0, out = []) {
  if (depth > 4 || out.length > 50) return out;
  let ents = [];
  try { ents = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = join(root, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith(".")) headCandidates(p, depth + 1, out); continue; }
    if (!/\.(astro|html?|njk|liquid|hbs|handlebars|erb|php|tsx|jsx|vue|svelte|ejs|pug|twig|gohtml|tmpl)$/.test(e.name)) continue;
    try { if (statSync(p).size > 512_000) continue; } catch { continue; }
    const t = readFileSync(p, "utf8");
    if (!/<\/head>/i.test(t)) continue;
    const rel = relative(DIR, p);
    const score = (/(layout|partial|_includes|includes|templates|theme)/i.test(rel) ? 0 : 2) + (/(base|head|layout|default|main|app|document)/i.test(basename(p)) ? 0 : 1) + depth / 10;
    out.push({ file: rel, score });
  }
  return out.sort((a, b) => a.score - b.score);
}
/** inserts the snippet before </head>; "present" when the file already has it */
function patchFile(file, snippet, site) {
  const p = resolve(DIR, file);
  if (!existsSync(p)) fail(2, "patch_missing", `${file} does not exist.`, "Pass the layout file that holds </head>.");
  const t = readFileSync(p, "utf8");
  const esc = site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const old = new RegExp(`<script[^>]*src="[^"]*script\\.js"[^>]*data-site="${esc}"[^>]*></script>`).exec(t);
  if (old && old[0] === snippet) return "present";
  if (old) { writeFileSync(p, t.replace(old[0], snippet)); return "updated"; } // e.g. local -> deployed
  const i = t.search(/<\/head>/i);
  if (i < 0) fail(2, "patch_no_head", `${file} has no </head>.`, "Pick the layout that renders <head> (humble shows candidates when run interactively).");
  const indent = /([ \t]*)<\/head>/i.exec(t)?.[1] ?? "";
  writeFileSync(p, t.slice(0, i) + `  ${snippet}\n${indent}` + t.slice(i));
  return "patched";
}

// ------------------------------------------------------------------------------------------- agents

function mcpUrl(c) {
  return apiBase(c) + "api/mcp";
}
/** the commands for each agent (the agent token in place) */
function agentCommands(c, token) {
  const url = mcpUrl(c);
  return {
    claude_code: `claude mcp add --transport http --scope user humble ${url} --header "Authorization: Bearer ${token}"`,
    codex: `codex mcp add humble --url ${url} --bearer-token-env-var HUMBLE_TOKEN   # and export HUMBLE_TOKEN=${token}`,
    gemini_cli: `gemini mcp add --transport http humble ${url} --header "Authorization: Bearer ${token}"`,
    vscode: `code --add-mcp '${JSON.stringify({ name: "humble", type: "http", url, headers: { Authorization: "Bearer " + token } })}'`,
    cursor: `~/.cursor/mcp.json: ${JSON.stringify({ mcpServers: { humble: { url, headers: { Authorization: "Bearer " + token } } } })}`,
    url_only_clients: `${url}?key=${token}   (claude.ai / ChatGPT custom connectors: no headers; the agent key rides in the URL)`,
  };
}
function hasCmd(name) {
  return spawnSync(process.platform === "win32" ? "where" : "sh", process.platform === "win32" ? [name] : ["-c", `command -v ${name}`], { stdio: "ignore" }).status === 0;
}
/** Claude Code: (re)register the MCP at user scope and install the skill; returns what happened */
function registerClaude(c, token) {
  if (!hasCmd("claude")) return { agent: "claude_code", registered: false, why: "claude is not on PATH" };
  spawnSync("claude", ["mcp", "remove", "humble", "--scope", "user"], { stdio: "ignore" });
  const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "--scope", "user", "humble", mcpUrl(c), "--header", `Authorization: Bearer ${token}`], { encoding: "utf8" });
  if (r.status !== 0) return { agent: "claude_code", registered: false, why: (r.stderr || r.stdout || "").trim().slice(0, 300) };
  let skill = null;
  const src = join(RUNTIME, "agent/skill/SKILL.md");
  if (existsSync(src)) {
    skill = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills/humble/SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    cpSync(src, skill);
  }
  return { agent: "claude_code", registered: true, scope: "user", skill };
}

// ----------------------------------------------------------------------------------- first view

async function waitFirstView(c, keys, seconds) {
  const t0 = Date.now(), sites = c.sites.map((s) => s.site);
  let dots = 0;
  while (Date.now() - t0 < seconds * 1000) {
    for (const site of sites) {
      try {
        const r = await api(c, "v1/realtime", { key: keys.owner, site });
        if (r.status === 200 && r.json?.visitors > 0) {
          if (!JSON_OUT && dots) process.stdout.write("\n");
          return { site, path: r.json.pages?.[0]?.key ?? null, after_s: Math.round((Date.now() - t0) / 1000) };
        }
      } catch {}
    }
    if (!JSON_OUT && INTERACTIVE) { process.stdout.write(dots++ ? "." : "  waiting for the first view (open your site in a browser; Ctrl-C to stop, everything is set up)"); }
    await sleep(3000);
  }
  if (!JSON_OUT && dots) process.stdout.write("\n");
  return null;
}

// --------------------------------------------------------------------------------------- commands

async function setupInstall({ adding } = {}) {
  prereqs();
  let c = loadConfig();
  const keys = loadKeys();
  const dry = !!flags["dry-run"], own = ownWorkers(c, keys);
  // --local starts or keeps a local trial; --deploy moves it to Cloudflare; otherwise the mode stays as it was
  const local = flags.deploy ? false : flags.local !== undefined ? !!flags.local : c?.mode === "local";
  if (!local && !dry && c?.mode === "local") stopLocal();
  const fresh = !c;
  // ---- the questions (only the site; everything else has a default)
  let site = adding ?? flags.site;
  if (!site && !c) {
    site = await ask("Your site's hostname (e.g. blog.example.com):");
    if (!site) fail(2, "site_required", "Which site should humble count?", "Pass --site blog.example.com.");
  }
  if (site) site = normHost(site);
  if (c && site && !adding && !c.sites.some((s) => s.site === site))
    fail(2, "already_installed", `This folder already has an install (${c.sites.map((s) => s.site).join(", ")}).`, `To count ${site} too: npx humble-analytics add-site ${site}`);
  const tz = String(flags.tz ?? c?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC");
  if (!validTz(tz)) fail(2, "bad_tz", `Unknown time zone ${tz}.`, "An IANA name, e.g. Europe/Berlin.");
  const name = String(flags.name ?? c?.name ?? "humble");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) fail(2, "bad_name", `Worker name ${name} is not allowed.`, "Lowercase letters, digits and dashes.");
  c ??= { version: 1, platform: "cloudflare", name, tz, public: false, sites: [] };
  c.name = name;
  c.tz = tz;
  if (flags.public !== undefined) c.public = flags.public === true || flags.public === "true";
  c.mode = local ? "local" : "deploy";
  if (local) c.local = { port: +(flags.port ?? c.local?.port ?? 8787) };
  else delete c.local;
  if (site && !c.sites.some((s) => s.site === site)) c.sites.push({ site, route: null });
  say(`humble ${VERSION}: ${fresh ? "installing" : adding ? `adding ${site}` : "updating"} in ${local ? "local wrangler dev" : "your Cloudflare account"} (${c.sites.map((s) => s.site).join(", ")}; times in ${tz})`);

  // ---- login + routes
  let state = null;
  if (!local && dry) {
    // no account needed: only the build is tried, and the address is decided by the real deploy
    for (const s of c.sites) if (s.route !== "zone") s.route = "workers-dev";
  } else if (!local) {
    const who = await login(c);
    c.cloudflare = { ...(c.cloudflare ?? {}), account_id: who.account_id };
    done(`logged in to Cloudflare${who.email ? " as " + who.email : ""}`);
    const want = String(flags.route ?? "auto");
    if (!["auto", "zone", "workers-dev"].includes(want)) fail(2, "bad_route", `--route ${want}?`, "auto, zone or workers-dev.", ["auto", "zone", "workers-dev"]);
    for (const s of c.sites) {
      if (s.route && s.route !== "local" && want === "auto") continue; // decided on an earlier run
      if (want === "workers-dev") { s.route = "workers-dev"; delete s.zone; continue; }
      const z = await findZone(s.site, who.account_id);
      if (z.zone) { s.route = "zone"; s.zone = z.zone; done(`${s.site}: zone ${z.zone} is on your account, so the dashboard goes to https://${s.site}/_a/ (same origin as the blog)`); }
      else if (want === "zone") fail(2, "zone_not_found", `No zone for ${s.site} on this account (${z.why}).`, "Use --route workers-dev, or add the domain to Cloudflare first.");
      else { s.route = "workers-dev"; delete s.zone; done(`${s.site}: not a zone on this account (${z.why}), so humble runs on workers.dev`); }
    }
    state = await mayDeploy(c, own);
  } else for (const s of c.sites) s.route = "local";

  // ---- keys, stage, deploy
  if (!keys.owner) { keys.owner = "hb_owner_" + b64url(24); saveKeys(keys); done("generated the owner key (.humble/keys.json, mode 600)"); }
  const w = stage(c, keys);
  if (local) {
    await runLocal(c, w);
    done(`running locally at http://localhost:${c.local.port}/_a/ (wrangler dev; data in .humble/state)`);
  } else {
    step(dry ? "building (wrangler deploy --dry-run)…" : "deploying (wrangler deploy)…");
    const mark = (st) => { // workers.json with this Worker's state; null: not ours after all
      const { account_id } = c.cloudflare, rest = own.filter((x) => x.name !== c.name || x.account_id !== account_id);
      writeJson(workersPath(), st ? [...rest, { name: c.name, account_id, state: st }] : rest);
    };
    if (state) mark(state);
    let url;
    try { url = deployCloud(c, keys, w); } catch (e) {
      // half-way: ours if the upload got there; else forget it, so the next run looks again
      if (state === "replacing") mark(uploaded(c.name) ? "deployed" : null);
      if (state === "new" && !uploaded(c.name) && lookUpWorker(c.name, c.cloudflare.account_id).state === "missing") mark(null);
      throw e;
    }
    if (state) mark("deployed");
    if (url && !dry) c.cloudflare.workers_dev = url;
    done(dry ? "dry run: the Worker builds (nothing uploaded)" : `deployed Worker ${c.name}${url ? " (" + url + ")" : ""}`);
  }
  if (local || !dry) saveConfig(c);
  if (dry) return { c, keys, dry: true };
  await waitHealthy(c);
  const made = await ensureReadToken(c, keys);
  done(made ? `made the agents' key (${AGENT_KEY})` : `kept the agents' key (${AGENT_KEY})`);
  return { c, keys };
}

async function snippetStep(c, sites) {
  const out = [];
  for (const site of sites) {
    const entry = c.sites.find((x) => x.site === site);
    applyOptIns(entry);
    const snippet = snippetFor(c, site);
    const row = { site, snippet, patched: null };
    const kept = (entry?.patched_files ?? (entry?.patched_file ? [entry.patched_file] : [])).filter((f) => existsSync(resolve(DIR, f)));
    const files = flags.patches ?? kept;
    let file = files[0] ?? null;
    out.push(row);
    if (flags["no-patch"]) continue;
    if (!file && INTERACTIVE && sites.length === 1) {
      const cands = headCandidates();
      if (cands.length) {
        say(`\nFound a layout with </head>: ${cands[0].file}${cands.length > 1 ? ` (also: ${cands.slice(1, 3).map((x) => x.file).join(", ")})` : ""}`);
        const a = INTERACTIVE ? String(await ask(`Add the snippet to ${cands[0].file}? (Y/n, or type another path)`, "")).trim() : "";
        file = !a || /^y/i.test(a) ? cands[0].file : /^n/i.test(a) ? null : a;
      }
    }
    if (file) {
      const all = [file, ...files.slice(1)].map((f) => ({ file: f, result: patchFile(f, snippet, site) }));
      row.patched = all[0]; entry.patched_file = file;
      if (all.length > 1) { row.patched_files = all; entry.patched_files = all.map((x) => x.file); } else delete entry.patched_files;
    }
  }
  saveConfig(c);
  return out;
}

function summary(c, keys, snippets, agent) {
  const sites = c.sites.map((s) => ({ site: s.site, route: s.route, dashboard: dashboardUrl(c, s.site), owner_link: dashboardUrl(c, s.site, keys.owner),
    snippet: snippetFor(c, s.site), ...(snippets?.find((x) => x.site === s.site)?.patched ? { patched: snippets.find((x) => x.site === s.site).patched } : {}),
    ...(snippets?.find((x) => x.site === s.site)?.patched_files ? { patched_files: snippets.find((x) => x.site === s.site).patched_files } : {}) }));
  return { platform: c.platform, mode: c.mode, worker: c.name, tz: c.tz, sites,
    mcp: { url: mcpUrl(c), read_token: keys.read?.token ?? null, token_scope: keys.read ? AGENT_SCOPE : null, registered: agent ?? null, commands: keys.read ? agentCommands(c, keys.read.token) : null },
    ...(c.mode === "local" ? { local_note: "Local trial: the snippet points at localhost. Deploy with `npx humble-analytics init --deploy`; it replaces the snippet in the patched file." } : {}),
    llms_txt: apiBase(c) + "llms.txt", config_file: relative(process.cwd(), join(DIR, CONFIG)) || CONFIG, keys_file: relative(process.cwd(), keysPath()) };
}

function printHuman(s, c) {
  say("");
  for (const x of s.sites) {
    say(`${x.site}`);
    if (x.patched) say(`  snippet: ${(x.patched_files ?? [x.patched]).map((p) => `${p.result === "present" ? "already in" : "added to"} ${p.file}`).join(", ")}`);
    else { say("  Add this line to every page, before </head>:"); say(`    ${x.snippet}`); }
    say(`  Your dashboard (this link holds your owner key: keep it private, it is saved in this browser once opened):`);
    say(`    ${x.owner_link}`);
  }
  say("");
  if (s.mcp.registered?.registered) say(`Claude Code: humble is connected (MCP "humble", ${AGENT_KEY}: it may add private notes to your chart; only you publish them). Ask it: "How did my blog do this week?"`);
  else {
    say(`Connect an agent (${AGENT_KEY} key):`);
    for (const k of ["claude_code", "codex", "gemini_cli"]) say(`  ${k}: ${s.mcp.commands[k]}`);
    say(`  others: npx humble-analytics connect --print`);
  }
  if (c.mode === "local") say(`\nLocal trial: stop with \`npx humble-analytics stop\` (data stays in .humble/state). To go live: \`npx humble-analytics init --deploy\`.`);
}

async function cmdInit({ adding } = {}) {
  const t0 = Date.now();
  const { c, keys, dry } = await setupInstall({ adding });
  if (dry) return Object.assign(result, { ok: true, dry_run: true, worker_dir: join(STATE, "worker") });
  const sites = adding ? [normHost(adding)] : c.sites.map((s) => s.site);
  const snippets = await snippetStep(c, sites);
  let agent = null;
  const which = String(flags.agent ?? (adding ? "none" : "auto"));
  if (which === "auto" || which === "claude") {
    agent = registerClaude(c, keys.read.token);
    if (agent.registered) done(`connected Claude Code (MCP "humble", user scope, ${AGENT_KEY}) and installed the humble skill`);
    else if (which === "claude") warn(`Claude Code not connected: ${agent.why}`);
  }
  const s = summary(c, keys, snippets, agent);
  Object.assign(result, s);
  if (!JSON_OUT) printHuman(s, c);
  // ---- the first view
  const wait = flags["no-wait"] ? 0 : flags.wait !== undefined ? +flags.wait : JSON_OUT || !INTERACTIVE ? 0 : 600;
  result.setup_s = Math.round((Date.now() - t0) / 100) / 10;
  if (wait > 0) {
    say("");
    const hit = await waitFirstView(c, keys, wait);
    result.first_view = hit;
    result.first_view_s = hit ? Math.round((Date.now() - t0) / 100) / 10 : null;
    if (hit) done(`first view counted on ${hit.site}${hit.path ? " (" + hit.path + ")" : ""}: humble is live.`);
    else { warn(`no view yet after ${wait} s. Check the snippet is on the live pages, then: npx humble-analytics wait`); throw new Exit(5, { code: "no_first_view", message: `No view within ${wait} s.`, hint: "Deploy the blog with the snippet, open a page, then run `npx humble-analytics wait`." }); }
  } else result.next = ["Put the snippet on the live pages (deploy the blog).", "Open a page, then run `npx humble-analytics wait --timeout 120` to confirm the first view."];
  result.ok = true;
}

async function cmdWait() {
  const c = need();
  const keys = loadKeys();
  const t = +(flags.timeout ?? 300);
  const hit = await waitFirstView(c, keys, t);
  if (!hit) throw new Exit(5, { code: "no_first_view", message: `No view within ${t} s.`, hint: "Is the snippet on the live page? Ad blockers and localhost are not counted (local mode: the snippet has data-allow-local)." });
  done(`first view counted on ${hit.site}${hit.path ? " (" + hit.path + ")" : ""}`);
  Object.assign(result, { ok: true, first_view: hit });
}

function need() {
  const c = loadConfig();
  if (!c) fail(2, "no_install", `No ${CONFIG} in ${DIR}.`, "Run `npx humble-analytics init` first (or pass --dir to the install folder).");
  return c;
}

async function cmdConnect() {
  const c = need();
  const keys = loadKeys();
  if (!keys.owner) fail(2, "no_keys", "No owner key in .humble/keys.json.", "Run `npx humble-analytics init` in the install folder.");
  await ensureReadToken(c, keys);
  const cmds = agentCommands(c, keys.read.token);
  let agent = null;
  if (!flags.print) {
    agent = registerClaude(c, keys.read.token);
    if (agent.registered) done(`connected Claude Code (MCP "humble", user scope, ${AGENT_KEY}) and installed the humble skill`);
    else warn(`Claude Code not connected: ${agent.why}`);
  }
  if (!JSON_OUT) say(`The agents' key: ${AGENT_KEY} (scope ${AGENT_SCOPE}). Notes it writes are private; only you publish them.`);
  if (!JSON_OUT) for (const [k, v] of Object.entries(cmds)) say(`${k}:\n  ${v}`);
  Object.assign(result, { ok: true, mcp: { url: mcpUrl(c), token_scope: AGENT_SCOPE, registered: agent, commands: cmds } });
}

async function cmdToken() {
  const c = need();
  const keys = loadKeys();
  const sub = pos[0] ?? "list";
  if (sub === "list") {
    const r = await api(c, "tokens", { key: keys.owner });
    if (r.status !== 200) fail(4, "api_failed", `HTTP ${r.status}`, r.json?.hint ?? "");
    if (!JSON_OUT) for (const t of r.json.tokens) say(`${t.id}  ${t.name.padEnd(12)} ${(t.scope ?? "read").padEnd(12)} ${t.revoked ? "revoked " + t.revoked : "live"}  created ${t.created}${t.last_used ? "  last used " + t.last_used : ""}`);
    return Object.assign(result, { ok: true, tokens: r.json.tokens });
  }
  if (sub === "create") {
    // --scope read (default) | annotate | raw | annotate,raw (src/core/scopes.ts); --raw adds raw. The server validates.
    const scope = [String(flags.scope === true || flags.scope === undefined ? "read" : flags.scope), ...(flags.raw ? ["raw"] : [])].join(",");
    const r = await api(c, "tokens", { key: keys.owner, method: "POST", body: { name: String(flags.name ?? "agent"), scope } });
    if (r.status !== 201) fail(r.status === 400 ? 2 : 4, r.json?.code ?? "api_failed", r.json?.message ?? `HTTP ${r.status}`, r.json?.hint ?? "", r.json?.valid_values);
    const what = { read: "read-only", annotate: "read + annotate", raw: "read + raw events", "annotate,raw": "read + annotate + raw events" }[r.json.scope] ?? r.json.scope;
    say(`${what} key ${r.json.id} (${r.json.name}, scope ${r.json.scope}); shown once:\n  ${r.json.token}`);
    return Object.assign(result, { ok: true, token: r.json });
  }
  if (sub === "revoke") {
    const id = pos[1];
    if (!id) fail(2, "id_required", "Which token?", "npx humble-analytics token list shows the ids.");
    const r = await api(c, "tokens/" + id, { key: keys.owner, method: "DELETE" });
    if (r.status !== 200) fail(4, r.json?.code ?? "api_failed", r.json?.message ?? `HTTP ${r.status}`, r.json?.hint ?? "");
    if (keys.read?.id === id) { delete keys.read; saveKeys(keys); }
    done(`revoked ${id} (agents using it stop within a minute)`);
    return Object.assign(result, { ok: true, revoked: id });
  }
  fail(2, "bad_subcommand", `token ${sub}?`, "list, create [--name N] [--scope read|annotate|raw|annotate,raw] or revoke <id>.", ["list", "create", "revoke"]);
}

async function cmdStatus() {
  const c = need();
  const keys = loadKeys();
  const sites = [];
  let reachable = false;
  try { reachable = (await api(c, "health")).status === 200; } catch {}
  for (const s of c.sites) {
    let rt = null;
    if (reachable) try { rt = (await api(c, "v1/realtime", { key: keys.owner, site: s.site })).json; } catch {}
    sites.push({ site: s.site, route: s.route, dashboard: dashboardUrl(c, s.site), reading_now: rt?.visitors ?? null });
  }
  if (!JSON_OUT) { say(`${c.name} (${c.mode === "local" ? "local" : "Cloudflare"}): ${reachable ? "up" : "NOT reachable at " + apiBase(c)}`); for (const s of sites) say(`  ${s.site}: ${s.dashboard}${s.reading_now !== null ? `  (${s.reading_now} reading now)` : ""}`); }
  Object.assign(result, { ok: reachable, reachable, sites, mcp: { url: mcpUrl(c) } });
  if (!reachable) throw new Exit(4, { code: "not_reachable", message: `No answer from ${apiBase(c)}api/health.`, hint: c.mode === "local" ? "Run `npx humble-analytics init` again to restart the local server." : "Re-run `npx humble-analytics init` (safe)." });
}

function cmdLink() {
  const c = need();
  const keys = loadKeys();
  const links = c.sites.map((s) => ({ site: s.site, owner_link: dashboardUrl(c, s.site, keys.owner) }));
  if (!JSON_OUT) for (const l of links) say(`${l.site}: ${l.owner_link}`);
  Object.assign(result, { ok: true, links });
}

function cmdSnippet() {
  const c = need();
  const site = pos[0] ? normHost(pos[0]) : c.sites[0].site;
  const entry = c.sites.find((x) => x.site === site);
  if (!entry) fail(2, "unknown_site", `${site} is not in this install.`, `npx humble-analytics add-site ${site}`, c.sites.map((s) => s.site));
  applyOptIns(entry);
  saveConfig(c);
  const sn = snippetFor(c, site);
  const all = (flags.patches ?? []).map((f) => ({ file: f, result: patchFile(f, sn, site) }));
  if (all.length) result.patched = all[0];
  if (all.length > 1) result.patched_files = all;
  if (!JSON_OUT) say(all.length ? all.map((x) => `${x.result === "present" ? "already in" : "added to"} ${x.file}`).join("\n") : sn);
  Object.assign(result, { ok: true, site, snippet: sn });
}

function cmdStop() {
  const stopped = stopLocal();
  done(stopped ? "stopped the local server" : "no local server was running");
  Object.assign(result, { ok: true, stopped });
}

const HELP = `humble ${VERSION}: cookieless analytics in your own Cloudflare account

  npx humble-analytics init                 install or update: asks only for the site's hostname, then deploys, makes the keys,
                                            adds the snippet, connects your agent and waits for the first view
  npx humble-analytics add-site <host>      count one more site with the same install
  npx humble-analytics link                 your private dashboard link (it holds the key)
  npx humble-analytics connect [--print]    register the MCP with Claude Code (read + private notes; or print the commands for other agents)
  npx humble-analytics wait [--timeout S]   wait until the first view is counted
  npx humble-analytics status | snippet [host] [--patch FILE]...
  npx humble-analytics token list | create [--name N] [--scope read|annotate|raw|annotate,raw] | revoke <id>
  npx humble-analytics stop                 stop the local server (--local installs)

init flags: --site H  --tz Zone  --name humble  --route auto|zone|workers-dev  --account ID  --public
            --patch FILE (repeat per page) | --no-patch  --agent auto|claude|none  --wait S | --no-wait  --local [--port 8787] | --deploy  --dry-run
            --replace (overwrite a Worker with this name that was not deployed from this folder; without it init stops)
snippet opt-ins (init, add-site, snippet): --outbound (count clicks on links to other sites)  --files (count file downloads)
            --no-outbound | --no-files (turn off); each counted click is one more request
every command: --yes (no questions)  --json (one JSON object on stdout)  --dir PATH (the install folder, default .)
Exit codes: 0 ok, 2 needs an argument, 3 missing prerequisite (login), 4 a step failed, 5 no first view in time.
For agents: llms.txt next to the dashboard (/_a/llms.txt)`;

async function main() {
  try {
    if (flags.help || cmd === "help") { say(HELP); result.ok = true; result.help = HELP; }
    else if (cmd === "init") await cmdInit();
    else if (cmd === "add-site") { if (!pos[0]) fail(2, "site_required", "Which site?", "npx humble-analytics add-site blog2.example.com"); need(); await cmdInit({ adding: pos[0] }); }
    else if (cmd === "connect") await cmdConnect();
    else if (cmd === "wait") await cmdWait();
    else if (cmd === "token") await cmdToken();
    else if (cmd === "status") await cmdStatus();
    else if (cmd === "link") cmdLink();
    else if (cmd === "snippet") cmdSnippet();
    else if (cmd === "stop") cmdStop();
    else fail(2, "unknown_command", `Unknown command ${cmd}.`, "npx humble-analytics help", ["init", "add-site", "connect", "wait", "status", "link", "snippet", "token", "stop"]);
    if (JSON_OUT) process.stdout.write(json(result));
    process.exit(result.ok ? 0 : 4);
  } catch (e) {
    const code = e instanceof Exit ? e.exitCode : 4;
    const err = e instanceof Exit ? e.err : { code: "internal", message: String(e?.stack ?? e).slice(0, 800), hint: "Re-running is safe. If it repeats, report it with this message." };
    if (JSON_OUT) process.stdout.write(json({ ...result, ok: false, error: err }));
    else { say(`✗ ${err.message}`); if (err.hint) say(`  ${err.hint}`); if (err.valid_values) say(`  valid: ${err.valid_values.join(", ")}`); }
    process.exit(code);
  }
}
main();
