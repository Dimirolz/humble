// The dashboard of the VPS binary in a real Chrome over invented data: the key form, the overview, a filter, a note, the
// first run of an empty site.   CHROME=/path/to/chrome node targets/vps/test/dashboard.mjs [SHOTS_DIR]
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goto, launch, phone, sleep, until } from "../../../test/chrome.mjs";
import { fill } from "./demo.mjs";
import { start } from "./server.mjs";

const shots = process.argv[2], dir = mkdtempSync(join(tmpdir(), "humble-dash-"));
let fail = 0;
const ok = (c, what, extra) => { console.log(c ? "ok  " : "FAIL", what, c ? "" : JSON.stringify(extra ?? "").slice(0, 300)); if (!c) fail++; };
await fill(dir, { events: 12000, port: 8963 });
const s = await start(8962, { dir, test: false }), H = { authorization: "Bearer demo-key" };
const b = await launch();
await phone(b);
if (shots) mkdirSync(shots, { recursive: true });
const shot = async (n) => { if (shots) writeFileSync(join(shots, n + ".png"), Buffer.from((await b.cdp("Page.captureScreenshot", { format: "png" })).data, "base64")); };
const text = (q) => b.evalJs(`document.querySelector(${JSON.stringify(q)})?.textContent ?? ''`), all = () => b.evalJs("document.body.innerText");
const v1 = async (body) => (await fetch(s.url + "/api/v1/overview", { method: "POST", headers: H, body: JSON.stringify(body) })).json();
const num = (n) => n.toLocaleString("en-US");
try {
  await goto(b, s.url + "/"), await until(b, "!!document.querySelector('.keyform')"), await sleep(200);
  ok(/humble setup printed it once/.test(await text("#hb-key-where")) && !/Cloudflare|humble\.mjs/.test(await all()), "the key form says where the key is on a server", await text("#hb-key-where"));
  await shot("key-form");
  const type = async (key) => {
    await b.evalJs("(() => { const f = document.querySelector('#hb-key'); f.focus(); f.select(); })()");
    await b.cdp("Input.insertText", { text: key });
    await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };
  await type("wrong"), await until(b, "!!document.querySelector('.keyform .nerr')"), ok(true, "a wrong key gets a message");
  await type("demo-key"), await until(b, "!!document.querySelector('.tile .v')"), await sleep(400);
  const o = await v1({ period: "7d" });
  ok((await text(".tile .v")).replace(/\D/g, "") === String(o.totals.visitors), "the overview has the API's visitors", [await text(".tile .v"), o.totals.visitors]);
  ok((await all()).includes(o.lists.path.rows[0].title), "pages with their titles");
  ok(/IP Geolocation by DB-IP/.test(await all()), "the DB-IP link");
  ok(await b.evalJs("document.documentElement.scrollWidth <= innerWidth"), "no sideways scroll at 390 px");
  await shot("overview");
  const top = o.lists.path.rows.find((r) => r.key !== "/");
  await b.evalJs(`[...document.querySelectorAll('button, a, [role=button], tr, li')].filter((e) => e.textContent.includes(${JSON.stringify(top.title)})).at(-1).click()`);
  const f = await v1({ period: "7d", filters: [{ dim: "path", value: top.key }] });
  await until(b, `document.querySelector('.tile .v').textContent.replace(/\\D/g, '') === '${f.totals.visitors}'`, 5000).then(() => ok(true, `a tap on a page filters by it (${num(f.totals.visitors)} visitors)`), async () => ok(false, "a tap on a page filters by it", [await text(".tile .v"), f.totals.visitors]));
  await shot("filter");
  await goto(b, s.url + "/"), await until(b, "!!document.querySelector('.tile .v')");
  await b.evalJs("[...document.querySelectorAll('button, a')].find((x) => x.textContent.trim() === '30 days').click()"), await until(b, "document.querySelectorAll('.col').length === 30"), await sleep(400);
  // a note: tap a day without one, write it, find it in the API, delete it
  const tap = async (k) => {
    const [x, y] = await b.evalJs(`(() => { const r = document.querySelectorAll('.col')[${k}].getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await b.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const click = (q) => b.evalJs(`document.querySelector(${JSON.stringify(q)}).click()`), notes = async () => (await (await fetch(s.url + "/api/v1/annotations", { headers: H })).json()).annotations;
  const had = (await notes()).length;
  await tap(15), await until(b, "!!document.querySelector('.addnote')"), await click(".addnote"), await until(b, "!!document.querySelector('.notecard input[name=text]')"), await sleep(100);
  await b.cdp("Input.insertText", { text: "Bought a new oven" }), await shot("note-form"), await click("[data-note=save]");
  await until(b, "document.querySelector('.notecard .nt')?.textContent.includes('Bought a new oven')"), await shot("note");
  const day = (await v1({ period: "30d" })).series[15].t.slice(0, 10), made = (await notes()).find((n) => n.text === "Bought a new oven");
  ok(made?.date === day, "a note written on the chart is stored on that day", [made, day]);
  const button = (t) => `[...document.querySelectorAll('.notecard button')].find((x) => x.textContent === '${t}')`;
  await b.evalJs(button("Delete") + ".click()"), await until(b, `!!${button("Delete it")}`), await b.evalJs(button("Delete it") + ".click()");
  await until(b, "!document.querySelector('.notecard .nt')"), ok((await notes()).length === had, "and deleted from there");
  await b.evalJs("window.scrollTo(0, document.body.scrollHeight)"), await sleep(200), await shot("bottom");
} finally {
  ok(!b.errors.filter((e) => !/401|favicon/.test(e)).length, "no errors in the console", b.errors);
  b.close(), await s.kill(), rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `${fail} failed` : "all good");
process.exit(fail ? 1 : 0);
