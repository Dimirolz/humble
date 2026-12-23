// The installer never replaces a Worker it did not deploy. Runs the real cli/humble.mjs against a stand-in for wrangler
// (the answers of `wrangler deployments list` 4.158 and 4.177) and for the network; no Cloudflare account, no real wrangler.
//   node test/replace-test.mjs WORKDIR
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = resolve(process.argv[2]);
rmSync(work, { recursive: true, force: true });
let fail = 0, n = 0;
const ok = (c, what, extra) => { n++; console.log(c ? "ok  " : "FAIL", what, c || extra === undefined ? "" : JSON.stringify(extra).slice(0, 700)); if (!c) fail++; };

// ---- the package, with the stand-in as its wrangler
const pkg = join(work, "pkg"), wr = join(pkg, "node_modules/wrangler"), ACC = "acc-1";
mkdirSync(join(wr, "bin"), { recursive: true });
for (const f of ["humble.mjs", "package.json"]) cpSync(join(root, "cli", f), join(pkg, f));
symlinkSync(root, join(pkg, "runtime"));
writeFileSync(join(wr, "package.json"), '{"name":"wrangler","version":"0.0.0"}');
writeFileSync(join(wr, "bin/wrangler.js"), `
const fs = require("fs"), F = process.env.FAKE + "/cloud.json", st = JSON.parse(fs.readFileSync(F)), a = process.argv.slice(2);
const save = () => fs.writeFileSync(F, JSON.stringify(st)), quit = (code, out, err) => { fs.writeSync(1, out || ""); fs.writeSync(2, err || ""); process.exit(code); };
st.calls.push(a.join(" ")); save();
const ERR = (m) => "\\u001b[31m✘ \\u001b[41;31m[\\u001b[41;97mERROR\\u001b[41;31m]\\u001b[0m \\u001b[1mA request to the Cloudflare API failed.\\u001b[0m\\n\\n  " + m + "\\n";
if (a[0] === "whoami") quit(0, JSON.stringify({ loggedIn: true, email: "a@b.c", accounts: [{ id: st.account, name: "A" }] }));
if (a[0] === "auth") quit(1);
if (a[0] === "deployments") {
  const key = process.env.CLOUDFLARE_ACCOUNT_ID + "/" + a[a.indexOf("--name") + 1];
  if (st.look === "network") quit(1, "\\n", "A fetch request failed, likely due to a connectivity issue.\\n");
  if (st.look === "forbidden") quit(1, "\\n", ERR("Authentication error [code: 10000]"));
  if (st.look === "changed") quit(0, "Name: humble\\n");
  if (st.look === "changed-error") quit(1, "", ERR("There is no such Worker"));
  if (st.workers[key]) quit(0, JSON.stringify([{ id: "1", author_email: "a@b.c", created_on: "2026-11-01T10:00:00.000Z" }], null, 2));
  quit(1, "\\n", ERR("This Worker does not exist on your account. [code: 10007]"));
}
if (a[0] === "deploy") {
  const cfg = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\\/\\/.*\\n/, ""));
  if (a.includes("--dry-run")) quit(0, "--dry-run: exiting now.\\n");
  if (st.deploy === "before-upload") quit(1, "", ERR("fetch failed"));
  st.observability = cfg.observability;
  st.workers[cfg.account_id + "/" + cfg.name] = JSON.parse(fs.readFileSync(a[a.indexOf("--secrets-file") + 1])).DASHBOARD_TOKEN; save();
  if (st.deploy === "after-upload") quit(1, "Uploaded " + cfg.name + " (1.00 sec)\\n", ERR("the triggers failed [code: 10013]"));
  if (st.deploy === "lost-answer") quit(1, "", ERR("fetch failed"));
  quit(0, "Uploaded " + cfg.name + " (1.00 sec)\\nDeployed " + cfg.name + " triggers (1.00 sec)\\n  https://" + cfg.name + ".acct.workers.dev\\nCurrent Version ID: 1\\n");
}
quit(1, "", "unexpected: " + a.join(" "));
`);
// the deployed Worker, as far as the installer talks to it
writeFileSync(join(work, "net.mjs"), `
globalThis.fetch = async (u, o = {}) => {
  const p = new URL(u).pathname, j = (s, b) => new Response(JSON.stringify(b), { status: s });
  if (p.endsWith("/api/health")) return j(200, {});
  if (p.endsWith("/api/auth")) return j(200, { role: "annotate" });
  if (p.endsWith("/api/tokens")) return j(201, { id: "t1", token: "hb_an_test", created: 1 });
  throw new Error("no network in this test: " + u);
};`);

const cloudFile = join(work, "cloud.json");
const cloud = () => JSON.parse(readFileSync(cloudFile, "utf8"));
const set = (o) => writeFileSync(cloudFile, JSON.stringify({ ...cloud(), calls: [], look: "", deploy: "", ...o }));
const reset = (workers = {}) => writeFileSync(cloudFile, JSON.stringify({ account: ACC, workers, calls: [], look: "", deploy: "" }));
const env = { ...process.env, FAKE: work, CLAUDE_CONFIG_DIR: join(work, "claude") };
for (const k of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) delete env[k];
let dirs = 0;
const folder = () => { const d = join(work, "blog" + ++dirs); mkdirSync(d); return d; };
const node = [process.execPath, "--import", join(work, "net.mjs"), join(pkg, "humble.mjs")];
function humble(dir, ...args) {
  const r = spawnSync(node[0], [...node.slice(1), ...args, "--json"], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  let j = null;
  try { j = JSON.parse(r.stdout); } catch {}
  const calls = cloud().calls;
  return { code: r.status, j, err: j?.error?.code, msg: `${j?.error?.message} ${j?.error?.hint}`, stderr: r.stderr.slice(-300), looked: calls.some((c) => c.startsWith("deployments")), sent: calls.some((c) => c.startsWith("deploy ") && !c.includes("--dry-run")), calls };
}
const INIT = ["init", "--agent", "none", "--no-patch"], NEW = [...INIT, "--site", "blog.example.com"];
const owner = (d) => JSON.parse(readFileSync(join(d, ".humble/keys.json"), "utf8")).owner;
const HUMBLE = `${ACC}/humble`;

// ---- a free name, then updates
reset();
const mine = folder();
let r = humble(mine, ...NEW);
ok(r.code === 0 && r.looked && r.sent && cloud().workers[HUMBLE] === owner(mine), "a free name: deploys", r);
set({}); r = humble(mine, ...INIT);
ok(r.code === 0 && !r.looked && r.sent, "an update from the same folder: no check, no flag", r);
set({}); r = humble(mine, "add-site", "two.example.com", "--no-patch");
ok(r.code === 0 && !r.looked && r.sent, "add-site from the same folder: the same", r);
set({ workers: { ...cloud().workers, [`${ACC}/other`]: "x" } }); r = humble(mine, ...INIT, "--name", "other");
ok(r.err === "worker_exists" && !r.sent && JSON.parse(readFileSync(join(mine, "humble.json"), "utf8")).name === "humble", "the same folder, another name that is taken: stops, humble.json keeps its name", r);
set({ account: "acc-2", workers: { ...cloud().workers, "acc-2/humble": "x" } }); r = humble(mine, ...INIT, "--account", "acc-2");
ok(r.err === "worker_exists" && !r.sent, "the same folder, the same name on another account: stops", r);

// ---- the name is taken
reset({ [HUMBLE]: "theirs" });
const second = folder();
r = humble(second, ...NEW, "--yes");
ok(r.code === 2 && r.err === "worker_exists" && !r.sent && cloud().workers[HUMBLE] === "theirs", "the name is taken: exit 2, nothing uploaded, --yes does not help", r);
ok(/2026-11-01/.test(r.msg) && /--name/.test(r.msg) && /folder/.test(r.msg) && /--replace/.test(r.msg), "it says what is there and the three choices", r.msg);
ok(!existsSync(join(second, "humble.json")) && !existsSync(join(second, ".humble/keys.json")), "a stopped install leaves no config and no keys");
set({}); r = humble(second, ...NEW, "--name", "humble-two");
ok(r.code === 0 && cloud().workers[HUMBLE] === "theirs" && cloud().workers[`${ACC}/humble-two`] === owner(second), "--name: a second Worker, the first is untouched", r);
const third = folder();
set({ deploy: "before-upload" }); r = humble(third, ...NEW, "--replace");
ok(r.err === "deploy_failed" && cloud().workers[HUMBLE] === "theirs", "--replace, the upload fails", r);
set({}); r = humble(third, ...NEW);
ok(r.err === "worker_exists" && !r.sent, "a failed --replace is not a permission for the next run", r);
set({}); r = humble(third, ...NEW, "--replace");
ok(r.code === 0 && r.sent && cloud().workers[HUMBLE] === owner(third), "--replace: replaces", r);
set({}); r = humble(third, ...INIT);
ok(r.code === 0 && !r.looked && r.sent, "then an update needs no flag", r);

// ---- no clear answer
for (const look of ["network", "forbidden", "changed", "changed-error"]) {
  reset(); set({ look }); r = humble(folder(), ...NEW);
  ok(r.code === 4 && r.err === "worker_check_failed" && !r.sent && r.msg.length > 120, `no clear answer (${look}): stops with the reason`, r);
}

// ---- a first deploy that failed half-way
for (const [deploy, looks] of [["after-upload", false], ["lost-answer", false], ["before-upload", true]]) {
  reset(); set({ deploy }); const d = folder(); r = humble(d, ...NEW);
  const key = owner(d);
  ok(r.err === "deploy_failed", `the first deploy fails (${deploy})`, r);
  set({}); r = humble(d, ...NEW);
  ok(r.code === 0 && r.sent && r.looked === looks && owner(d) === key, "it can be repeated, with the same key", r);
}
reset(); set({ deploy: "before-upload" }); const late = folder(); humble(late, ...NEW);
set({ workers: { [HUMBLE]: "theirs" } }); r = humble(late, ...NEW);
ok(r.err === "worker_exists" && !r.sent, "nothing had arrived and the name was taken since: stops", r);

// ---- installs made before this check (no .humble/workers.json)
const old = (d, log) => {
  mkdirSync(join(d, ".humble"));
  writeFileSync(join(d, "humble.json"), JSON.stringify({ version: 1, platform: "cloudflare", name: "humble", tz: "UTC", public: false, sites: [{ site: "blog.example.com", route: "workers-dev" }], mode: "deploy", cloudflare: { account_id: ACC, workers_dev: "https://humble.acct.workers.dev" } }));
  if (log === null) return;
  writeFileSync(join(d, ".humble/keys.json"), JSON.stringify({ owner: "hb_owner_old", read: { id: "t1", token: "hb_an_old" } }));
  writeFileSync(join(d, ".humble/deploy.log"), log);
};
for (const [what, log] of [["", "Uploaded humble (1.00 sec)\n"], [" whose last update failed", "fetch failed\n"]]) {
  reset({ [HUMBLE]: "hb_owner_old" }); const d = folder(); old(d, log); r = humble(d, ...INIT);
  ok(r.code === 0 && !r.looked && r.sent && cloud().workers[HUMBLE] === "hb_owner_old", `an older install${what} updates without a question and keeps its key`, r);
  const o = cloud().observability; // such an install had the logs on, and wrangler changes only what the config says
  ok(o?.enabled === false && o.logs?.enabled === false && o.logs.invocation_logs === false && o.traces?.enabled === false, "and the update turns the stored logs and traces off", o);
}
reset({ [HUMBLE]: "hb_owner_old" });
const early = folder(); old(early, "x"); humble(early, ...INIT, "--name", "humble-two"); set({}); r = humble(early, ...INIT, "--name", "humble");
ok(r.code === 0 && !r.looked && r.sent, "an older install that made a second Worker still owns the first", r);

// ---- the blog's repo cloned elsewhere: humble.json without .humble (the owner key)
const clone = folder(); old(clone, null);
reset({ [HUMBLE]: "hb_owner_old" });
for (const again of ["", " (again)"]) {
  set({}); r = humble(clone, ...INIT);
  ok(r.err === "worker_exists" && !r.sent && cloud().workers[HUMBLE] === "hb_owner_old", "a clone without the keys: stops" + again, r);
}
set({}); r = humble(clone, ...INIT, "--dry-run");
ok(r.code === 0 && !r.looked && !r.sent, "a dry run there does not check", r);
set({}); r = humble(clone, ...INIT, "--deploy");
ok(r.err === "worker_exists" && !r.sent, "and is not a deploy of its own afterwards", r);

const trial = folder(); old(trial, null); mkdirSync(join(trial, ".humble"), { recursive: true });
writeFileSync(join(trial, ".humble/keys.json"), JSON.stringify({ owner: "hb_owner_trial" })); // as --local leaves it
set({}); r = humble(trial, ...INIT, "--deploy");
ok(r.err === "worker_exists" && !r.sent, "nor does a local trial's key make the Worker its own", r);

// ---- no account needed
reset({ [HUMBLE]: "theirs" });
const dry = folder(); r = humble(dry, ...NEW, "--dry-run");
ok(r.code === 0 && r.calls.length === 1 && r.calls[0].startsWith("deploy ") && !existsSync(join(dry, "humble.json")), "--dry-run: only the build, no login, no check, no humble.json", r);

// ---- in a terminal (util-linux `script` gives one)
if (process.platform === "linux" && spawnSync("script", ["--version"]).status === 0) {
  const tty = (d, answer, ...args) => {
    const line = [...node, ...args].map((x) => `'${x}'`).join(" ");
    const p = spawnSync("sh", ["-c", `(sleep 2; printf '${answer}\\n'; sleep 3) | script -qec "${line}" /dev/null`], { cwd: d, env, encoding: "utf8", timeout: 60_000 });
    return { code: p.status, out: p.stdout, sent: cloud().calls.some((c) => c.startsWith("deploy ")) };
  };
  const args = [...NEW, "--no-wait"];
  reset({ [HUMBLE]: "theirs" }); let t = tty(folder(), "", ...args);
  ok(/Replace humble\? \(y\/N\)/.test(t.out) && t.code === 2 && !t.sent, "in a terminal: asks, and Enter means no", t);
  reset({ [HUMBLE]: "theirs" }); const d = folder(); t = tty(d, "y", ...args);
  ok(t.code === 0 && t.sent && cloud().workers[HUMBLE] === owner(d), "in a terminal: y replaces", t);
  reset(); t = tty(folder(), "", ...args);
  ok(!/Replace/.test(t.out) && t.code === 0 && t.sent, "in a terminal, a free name: no question", t);
} else console.log("skip the questions in a terminal: no `script` here");

console.log(`${n - fail}/${n} ok`);
process.exit(fail ? 1 : 0);
