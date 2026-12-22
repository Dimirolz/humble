// The key form of a private dashboard, in a real Chrome: installs with the CLI (--local) in a throwaway folder, then
// opens the dashboard without a key, with a wrong key, with the owner key, with the pasted owner link, by the owner
// link, with a read token, after that token is revoked, and as a public dashboard. Phone size. Exit 1 on any failure.
//   CHROME=/path/to/chrome node scripts/key-form-test.mjs WORKDIR [PORT] [CLI] [SHOTS_DIR]
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { goto, launch, phone, sleep, until } from "../dashboard-solid/bench/cdp.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [work, port = "8833", cliArg, shots] = process.argv.slice(2);
const cli = resolve(cliArg || join(here, "../cli/humble.mjs"));
let fail = 0, n = 0;
const ok = (c, what, extra) => { n++; console.log(c ? "ok  " : "FAIL", what, c || extra === undefined ? "" : JSON.stringify(extra).slice(0, 400)); if (!c) fail++; };
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, CLAUDE_CONFIG_DIR: join(work, "claude"), WRANGLER_SEND_METRICS: "false" };
const humble = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: work, env, encoding: "utf8", timeout: 240_000 });
  try { return JSON.parse(r.stdout); } catch { throw new Error(`humble ${args[0]}: ${r.stdout}${r.stderr}`); }
};
const init = (...args) => humble("init", "--local", "--site", "blog.test", "--yes", "--no-patch", "--agent", "none", "--port", port, ...args);

let b;
try {
  if (!init().ok) throw new Error("init failed");
  const link = humble("link").links[0].owner_link, owner = JSON.parse(readFileSync(join(work, ".humble/keys.json"), "utf8")).owner;
  const url = link.split("#")[0];
  b = await launch();
  await phone(b);
  let nav = 0;
  const open = (hash = "") => goto(b, `${url}&n=${++nav}${hash}`); // a new document each time
  const FORM = "!!document.querySelector('.keyform')", DATA = "!!document.querySelector('.tile .v') && !document.querySelector('.keyform')";
  const stored = () => b.evalJs("localStorage.getItem('humble-token')");
  const text = (s) => b.evalJs(`document.querySelector(${JSON.stringify(s)})?.textContent ?? ''`);
  const type = async (key) => {
    await b.evalJs("(() => { const f = document.querySelector('#hb-key'); f.focus(); f.select(); })()");
    await b.cdp("Input.insertText", { text: key });
    await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };
  const shot = async (name) => { if (shots) writeFileSync(join(shots, name + ".png"), Buffer.from((await b.cdp("Page.captureScreenshot", { format: "png" })).data, "base64")); };
  const clear = () => b.evalJs("localStorage.clear()");

  await open(); await until(b, FORM); await sleep(300);
  ok(/private/.test(await text(".keyform label")) && /npx humble-analytics link/.test(await text("#hb-key-where")), "no key: the form, and where the key is");
  ok(await b.evalJs("!document.querySelector('.banner.error') && !document.querySelector('.bar2') && !document.querySelector('main')"), "no error banner and no empty dashboard around it");
  ok(await b.evalJs(`(() => { const f = document.querySelector('form.keyform'), p = f.querySelector('input[type=password]'), u = f.querySelector('input[autocomplete=username]');
    return p.autocomplete === 'current-password' && !!p.name && !!u?.value && !!f.querySelector('button[type=submit]'); })()`), "a form password managers understand");
  ok(await b.evalJs("document.documentElement.scrollWidth <= innerWidth"), "no sideways scroll at 390 px");
  await shot("form-light");
  await phone(b, { dark: true }); await sleep(200); await shot("form-dark"); await phone(b);

  await type("hb_owner_wrong"); await until(b, "!!document.querySelector('.keyform .nerr')");
  ok(/does not work/.test(await text(".keyform .nerr")) && (await stored()) === null, "a wrong key: a message, nothing stored");
  await shot("form-wrong-key");
  await type("ключ"); await until(b, "!!document.querySelector('.keyform .nerr')");
  ok((await stored()) === null, "a key that cannot be sent: the same message");

  await type(owner); await until(b, DATA);
  ok((await stored()) === owner, "the owner key opens the dashboard and is stored");
  ok(await b.evalJs("!!document.querySelector('.firstrun') && document.querySelector('.site').textContent === 'blog.test' && !!document.querySelector('.live')"), "everything is there, as on a first visit");
  await open(); await until(b, DATA);
  ok(true, "a reload stays open");

  await clear(); await open(); await until(b, FORM);
  await type(link); await until(b, DATA);
  ok((await stored()) === owner, "the whole owner link pasted into the field works");

  await clear(); await open("#token=" + owner); await until(b, DATA);
  ok((await stored()) === owner && (await b.evalJs("location.hash")) === "", "the owner link works and leaves the address bar clean");
  await clear(); await open(); await until(b, FORM);
  await b.evalJs(`void (location.hash = "token=${owner}")`); await until(b, DATA);
  ok(true, "the owner link opened in a tab that shows the form works");

  const t = humble("token", "create", "--name", "reader").token;
  await clear(); await open("#token=" + t.token); await until(b, DATA);
  ok((await stored()) === t.token, "a read token opens it");
  humble("token", "revoke", t.id);
  await sleep(500); await open(); await until(b, FORM);
  ok(/saved key does not work/.test(await text(".keyform label")) && (await stored()) === null, "a revoked key leads back to the form and is forgotten");
  ok(await b.evalJs("!Object.keys(localStorage).some((k) => k.startsWith('humble-ov2:'))"), "and so are the views it had opened");

  if (!init("--public").ok) throw new Error("init --public failed");
  await clear(); await open(); await until(b, DATA);
  ok((await stored()) === null, "a public dashboard opens without a key");
  await open("#token=wrong"); await until(b, DATA);
  ok(true, "and with a bad one");
  const bad = b.errors.filter((e) => !/401/.test(e));
  ok(!bad.length, "no page errors", bad);
} catch (e) {
  ok(false, String(e?.message ?? e));
} finally {
  b?.close();
  humble("stop");
}
console.log(`${n - fail}/${n} ok`);
process.exit(fail ? 1 : 0);
