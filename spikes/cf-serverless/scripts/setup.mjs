#!/usr/bin/env node
// Non-interactive, idempotent setup. Prints one JSON object; exit codes: 0 ok, 2 bad arguments,
// 3 missing prerequisite, 4 a step failed.
//   npm run setup -- --target cloudflare --yes [--sites my-blog,other] [--blob d1|r2] [--trim delete|drop]
//                    [--name humble] [--cron "*/30 * * * *"] [--test-mode] [--lazy N] [--compact-on-query]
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
const known = ["target", "yes", "sites", "blob", "trim", "name", "cron", "test-mode", "lazy", "compact-on-query", "token"];
for (const a of args) if (a.startsWith("--") && !known.includes(a.slice(2))) done(2, { error: `unknown option ${a}`, usage: known });
const target = opt("target");
out.target = target ?? null;
if (!["cloudflare", "selfhost"].includes(target)) done(2, { error: "--target cloudflare|selfhost is required" });
if (!opt("yes", false)) done(2, { error: "pass --yes to confirm (setup writes wrangler.jsonc, .dev.vars and the local D1 database)" });
const blob = opt("blob", "d1"), trim = opt("trim", "delete");
if (!["d1", "r2"].includes(blob) || !["delete", "drop"].includes(trim)) done(2, { error: "--blob d1|r2, --trim delete|drop" });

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
const name = opt("name", "humble");
step("wrangler.jsonc", () => {
  const t = readFileSync(join(root, "wrangler.template.jsonc"), "utf8");
  const r2 = blob === "r2" ? `"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "${name}-blobs" }],` : "";
  const sites = opt("sites", "");
  const cfg = t
    .replaceAll("__NAME__", name)
    .replaceAll("__DB_NAME__", name)
    .replaceAll("__DB_ID__", "local-" + name) // `wrangler d1 create` gives the real id at deploy time
    .replace("__R2__", r2)
    .replace("__CRON__", opt("cron", "*/30 * * * *"))
    .replace("__SITES__", sites === true ? "" : sites)
    .replace("__BLOB_BACKEND__", blob)
    .replace("__LOG_TRIM__", trim)
    .replace("__TEST_MODE__", opt("test-mode", false) ? "1" : "")
    .replace("__LAZY__", String(opt("lazy", "") === true ? "" : opt("lazy", "")))
    .replace("__COMPACT_ON_QUERY__", opt("compact-on-query", false) ? "1" : "");
  const path = join(root, "wrangler.jsonc");
  const changed = !existsSync(path) || readFileSync(path, "utf8") !== cfg;
  if (changed) writeFileSync(path, cfg);
  return { changed };
});
let token;
step("owner token", () => {
  const path = join(root, ".dev.vars");
  const cur = existsSync(path) ? readFileSync(path, "utf8") : "";
  const m = /^OWNER_TOKEN=(.*)$/m.exec(cur);
  const want = opt("token", "");
  token = typeof want === "string" && want ? want : m ? m[1] : randomBytes(18).toString("base64url");
  if (!m || m[1] !== token) writeFileSync(path, cur.replace(/^OWNER_TOKEN=.*\n?/m, "") + `OWNER_TOKEN=${token}\n`);
  return { file: ".dev.vars", created: !m };
});
step("d1 migrations (local)", () => {
  const o = sh("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local"]);
  return { applied: /No migrations to apply/.test(o) ? "none (up to date)" : "applied" };
});
done(0, {
  token,
  run: "npm run dev   # http://127.0.0.1:8787 (dashboard), cron via /cdn-cgi/handler/scheduled",
  tracker: `<script defer data-site="${(opt("sites", "my-blog") === true ? "my-blog" : opt("sites", "my-blog")).split(",")[0]}" src="http://127.0.0.1:8787/script.js"></script>`,
  deploy: "see AGENTS.md#deploy (not run by setup)",
});
