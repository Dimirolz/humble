#!/usr/bin/env node
// Non-interactive, idempotent setup. Prints one JSON object; exit codes: 0 ok, 2 bad arguments,
// 3 missing prerequisite, 4 a step failed.
//   npm run setup -- --target cloudflare --yes
//       deploy config (edits wrangler.d1.jsonc vars: the v0.2 D1 mode): [--sites dimailin.com,other] [--tz Europe/Berlin]
//       [--public-dashboard true|false] [--d1-id <id from wrangler d1 create>] [--blob d1|r2] [--trim delete|drop] [--cron "7 * * * *"]
//       local-only (written to .dev.vars, which overrides vars under wrangler dev): [--token T]
//       [--test-mode] [--local-sites a,b (or "" for any)] [--lazy N] [--compact-on-query]
//   npm run setup -- --target selfhost --yes      (builds the static Go binary; needs Go)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const out = { ok: false, target: null, steps: [] };
function done(code, extra = {}) {
  Object.assign(out, extra, { ok: code === 0 });
  process.stdout.write(JSON.stringify(out, null, 1) + "\n");
  process.exit(code);
}
function opt(name, def) {
  const i = args.indexOf("--" + name);
  if (i < 0) return def;
  const v = args[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}
const known = ["target", "yes", "sites", "tz", "public-dashboard", "d1-id", "blob", "trim", "cron", "test-mode", "local-sites", "lazy", "compact-on-query", "token"];
for (const a of args) if (a.startsWith("--") && !known.includes(a.slice(2))) done(2, { error: `unknown option ${a}`, usage: known });
const target = opt("target");
out.target = target ?? null;
if (!["cloudflare", "selfhost"].includes(target)) done(2, { error: "--target cloudflare|selfhost is required" });
if (!opt("yes", false)) done(2, { error: "pass --yes to confirm (setup edits wrangler.d1.jsonc vars, writes .dev.vars and the local D1 database)" });
const blob = opt("blob"), trim = opt("trim");
if ((blob !== undefined && !["d1", "r2"].includes(blob)) || (trim !== undefined && !["delete", "drop"].includes(trim))) done(2, { error: "--blob d1|r2, --trim delete|drop" });

function validTz(tz) {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}
function siteOne() {
  const m = /"SITES":\s*"([^"]*)"/.exec(readFileSync(join(root, "wrangler.d1.jsonc"), "utf8"));
  return (m?.[1] || "my-blog").split(",")[0].trim();
}
function step(name, fn) {
  try {
    const r = fn();
    out.steps.push({ step: name, ok: true, ...(r && typeof r === "object" ? r : {}) });
  } catch (e) {
    out.steps.push({ step: name, ok: false, error: String(e.stderr ?? e.message ?? e).slice(0, 2000) });
    done(e.code === "PREREQ" ? 3 : 4, { error: `step ${name} failed` });
  }
}
const sh = (cmd, a, env = {}) => execFileSync(cmd, a, { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", ...env } }).toString();

step("node", () => {
  const major = +process.versions.node.split(".")[0];
  if (major < 20) throw Object.assign(new Error(`node >= 20 needed, have ${process.versions.node}`), { code: "PREREQ" });
  return { version: process.versions.node };
});

if (target === "selfhost") {
  step("go", () => ({ version: sh("go", ["version"]).trim() }));
  step("build", () => {
    sh("node", ["scripts/build-dashboard.mjs"]);
    sh("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", "humble", "."], { CGO_ENABLED: "0" });
    return { binary: "selfhost/humble" };
  });
  done(0, { run: "./selfhost/humble -data ./selfhost/data -addr :8080 (prints the owner token on first start)" });
}

step("dependencies", () => {
  if (existsSync(join(root, "node_modules/wrangler/package.json"))) return { installed: "already" };
  sh("npm", ["ci", "--no-audit", "--no-fund"]);
  return { installed: "npm ci" };
});
step("assets", () => JSON.parse(sh("node", ["scripts/build-dashboard.mjs"])));
const str = (k) => (typeof opt(k) === "string" ? opt(k) : opt(k) === true ? "" : undefined);
step("wrangler.d1.jsonc", () => {
  const path = join(root, "wrangler.d1.jsonc");
  let c = readFileSync(path, "utf8");
  const before = c;
  const setVar = (k, v) => {
    if (v === undefined) return;
    const re = new RegExp(`("${k}":\\s*)"[^"]*"`);
    if (!re.test(c)) throw new Error(`var ${k} not found in wrangler.d1.jsonc`);
    c = c.replace(re, `$1${JSON.stringify(v)}`);
  };
  if (str("tz") !== undefined && !validTz(str("tz"))) throw new Error(`unknown time zone ${str("tz")}`);
  setVar("SITES", str("sites"));
  setVar("TZ", str("tz"));
  if (str("public-dashboard") !== undefined) setVar("PUBLIC_DASHBOARD", ["true", "1", ""].includes(str("public-dashboard")) ? "true" : "false");
  setVar("BLOB_BACKEND", blob);
  setVar("LOG_TRIM", trim);
  if (str("cron")) c = c.replace(/("crons":\s*\[)"[^"]*"/, `$1${JSON.stringify(str("cron"))}`);
  if (blob === "r2") c = c.replace(/\/\/ ("r2_buckets":.*)/, "$1");
  if (blob === "d1") c = c.replace(/^(\s*)("r2_buckets":.*)/m, "$1// $2");
  if (str("d1-id")) {
    c = c.replace(/, "database_id": "[^"]*"/, "");
    c = c.replace(/("database_name": "[^"]*")/, `$1, "database_id": ${JSON.stringify(str("d1-id"))}`);
  }
  if (c !== before) writeFileSync(path, c);
  const vars = {};
  for (const m of c.matchAll(/^\s*"([A-Z_]+)":\s*"([^"]*)"/gm)) vars[m[1]] = m[2];
  return { changed: c !== before, vars };
});
let token;
step(".dev.vars (local secrets and overrides)", () => {
  const path = join(root, ".dev.vars");
  const cur = existsSync(path) ? readFileSync(path, "utf8") : "";
  const kv = Object.fromEntries(cur.split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  if (kv.OWNER_TOKEN && !kv.DASHBOARD_TOKEN) kv.DASHBOARD_TOKEN = kv.OWNER_TOKEN;
  delete kv.OWNER_TOKEN;
  const want = str("token");
  token = want || kv.DASHBOARD_TOKEN || randomBytes(18).toString("base64url");
  const created = !kv.DASHBOARD_TOKEN;
  kv.DASHBOARD_TOKEN = token;
  const flag = (k, v) => (v ? (kv[k] = v) : delete kv[k]);
  flag("TEST_MODE", opt("test-mode", false) ? "1" : "");
  if (str("local-sites") !== undefined) kv.SITES = str("local-sites"); else delete kv.SITES;
  flag("LAZY_COMPACT_EVERY", str("lazy") ?? "");
  flag("COMPACT_ON_QUERY", opt("compact-on-query", false) ? "1" : "");
  const next = Object.entries(kv).map(([k, v]) => `${k}=${v}\n`).join("");
  if (next !== cur) writeFileSync(path, next);
  return { file: ".dev.vars", token_created: created, overrides: Object.keys(kv).filter((k) => k !== "DASHBOARD_TOKEN") };
});
step("d1 migrations (local)", () => {
  const o = sh("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.d1.jsonc"]);
  return { applied: /No migrations to apply/.test(o) ? "none (up to date)" : "applied" };
});
done(0, {
  token,
  run: "npm run dev   # http://127.0.0.1:8787 (dashboard), cron via /cdn-cgi/handler/scheduled",
  dashboard: `http://127.0.0.1:8787/#token=${token}`,
  tracker: `<script defer data-site="${siteOne()}" data-allow-local src="http://127.0.0.1:8787/script.js"></script>`,
  deploy: "see DEPLOY.md (setup never deploys)",
});
