// Smoke test + phone screenshots of the dashboard against the real API v1 (wrangler dev, test mode: the
// page's clock comes from ?now=). From spikes/dashboard-design (fixtures) points it at a Worker.
//   node bench/smoke.mjs --base http://127.0.0.1:8797/_a/ --now 1744415111454299 [--data 1m|prod] [--search slug]
//        [--site site-a] [--token test-token] [--no-shots]
// --data 1m runs all 20 checks (the dataset needs >= 10 rows per list, a US country row, a path with --search
// in it); prod (a small real-shaped site) runs the ones that hold for any data. Saves shots/<data>-light.png,
// -dark.png (full page), plus a few state shots for 1m. Prints JSON checks; exit 1 on failure.
// The empty state is a view with no data (a clock in 2030); the error state is the first overview request
// failing (a fetch wrapper injected before the page's scripts), then the Retry button.
import { launch, phone, goto, until, sleep } from "./cdp.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const data = arg("--data", "1m"), shots = !process.argv.includes("--no-shots");
const OUT = new URL("../shots/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const token = arg("--token", "test-token"), now = arg("--now", ""), site = arg("--site", ""), term = arg("--search", "slug");
const root = arg("--base", "http://127.0.0.1:8797/_a/");
// every URL carries the token (the first load keeps it in localStorage) and the clock
const url = (extra = "", at = now) => `${root}?${at ? "now=" + at : ""}${site ? "&site=" + site : ""}${extra}#token=${token}`;
const checks = {}, fails = [];
const b = await launch();
const ready = `document.querySelector('.app')?.getAttribute('aria-busy') === 'false' && !!document.querySelector('[data-tile=visitors] .v')`;
const shot = async (name, full = true) => {
  if (!shots) return;
  const s = await b.cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: full });
  writeFileSync(`${OUT}/${name}.png`, Buffer.from(s.data, "base64"));
};
const c = async (k, expr) => (checks[k] = await b.evalJs(expr));
const expect = (k, ok) => { if (!ok) fails.push(k + ": " + JSON.stringify(checks[k])); };
const settle = async () => { await sleep(30); await until(b, ready); await sleep(50); };
try {
  for (const dark of [false, true]) {
    await phone(b, { dark });
    await goto(b, url());
    await until(b, ready + ` && document.querySelectorAll('.list .row').length >= ${data === "prod" ? 1 : 10}`);
    await sleep(300);
    await shot(`${data}-${dark ? "dark" : "light"}`);
  }
  await phone(b, { dark: false });
  await goto(b, url()); await settle();
  await c("mode", `document.documentElement.dataset.mode`);
  await c("tiles", `[...document.querySelectorAll('.tile')].map(t=>t.dataset.tile+'='+t.querySelector('.v').textContent+' '+t.querySelector('.delta').textContent).join(' | ')`);
  await c("cards", `[...document.querySelectorAll('.list')].map(l=>(l.querySelector('[role=tab][aria-selected=true]')?.textContent||l.querySelector('h2').textContent)+':'+l.querySelectorAll('.row').length).join(' ')`);
  expect("cards", (checks.cards.match(/:/g) || []).length === 5);
  await c("bars", `document.querySelectorAll('.plot .bar').length`);
  expect("bars", checks.bars === 7);
  // metric switch
  await b.evalJs(`document.querySelector('[data-tile=bounce_rate]').click()`); await sleep(50);
  await c("metric", `document.querySelector('#chart-h').textContent + ' / ' + location.search`);
  expect("metric", /Bounce rate per day/.test(checks.metric) && /m=bounce_rate/.test(checks.metric));
  await b.evalJs(`document.querySelector('[data-tile=visitors]').click()`);
  // chart tooltip by keyboard
  await b.evalJs(`document.querySelector('.plot').focus()`);
  await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await sleep(50);
  await c("tipKeyboard", `document.querySelector('.tip')?.innerText.replace(/\\n/g,' / ')`);
  expect("tipKeyboard", !!checks.tipKeyboard);
  // tabs with arrow keys
  await b.evalJs(`document.querySelector('.list [role=tab][aria-selected=true]').focus()`);
  await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await sleep(50);
  await c("tabKeys", `document.activeElement.textContent + ' selected=' + document.activeElement.getAttribute('aria-selected') + ' first=' + document.querySelector('.list .row')?.dataset.dim`);
  expect("tabKeys", /^Entry selected=true first=entry_page/.test(checks.tabKeys));
  await b.evalJs(`document.querySelector('.list [role=tab]').click()`);
  if (data === "1m") {
    // click to filter, focus kept on the clicked row
    await b.evalJs(`(()=>{const r=document.querySelector('.list .row[data-dim=country]'); r.focus(); r.click();})()`);
    await settle();
    await c("chip", `[...document.querySelectorAll('.chip')].map(x=>x.getAttribute('aria-label')).join(' | ') + ' / ' + location.search`);
    expect("chip", /Remove filter Country: .*United States/.test(checks.chip) && /f=country%3AUS/.test(checks.chip));
    await c("afterFilter", `document.querySelector('[data-tile=visitors] .v').textContent + ' focus=' + (document.activeElement.dataset.key||document.activeElement.tagName)`);
    expect("afterFilter", /focus=US/.test(checks.afterFilter));
    await shot("1m-filtered-light", false);
    await c("selRow", `[...document.querySelectorAll('.row.sel')].map(r=>r.dataset.key+' pressed='+r.getAttribute('aria-pressed')).join(',')`);
    expect("selRow", checks.selRow === "US pressed=true");
    await b.evalJs(`document.querySelector('.row.sel').click()`); await settle();
    await c("toggleOff", `document.querySelectorAll('.chip').length`);
    expect("toggleOff", checks.toggleOff === 0);
    await b.evalJs(`document.querySelector('.list .row[data-dim=country]').click()`); await settle();
    await b.evalJs(`document.querySelector('.list .row[data-dim=path]').click()`); await settle();
    await c("twoChips", `document.querySelectorAll('.chip').length + ' clearAll=' + !!document.querySelector('.filters .link')`);
    await b.evalJs(`document.querySelector('.chip').click()`); await settle();
    await b.evalJs(`document.querySelector('.chip').click()`); await settle();
    await c("chipsLeft", `document.querySelectorAll('.chip').length`);
    expect("chipsLeft", checks.chipsLeft === 0);
    // period switch + stale guard (Today clicked right after 30 days)
    await b.evalJs(`document.querySelector('[data-period="30d"]').click(); document.querySelector('[data-period=today]').click()`);
    await settle();
    await c("today", `document.querySelectorAll('.plot .bar').length + ' ' + document.querySelector('#chart-h').textContent + ' ' + document.querySelector('[data-period=today]').getAttribute('aria-pressed')`);
    expect("today", /^24 Visitors per hour true/.test(checks.today));
    await b.evalJs(`document.querySelector('[data-period="30d"]').click()`); await settle();
    await c("p30", `document.querySelectorAll('.plot .bar').length`);
    expect("p30", checks.p30 === 30);
    // show more -> dialog with search
    await b.evalJs(`(()=>{const m=document.querySelector('[data-more=path]'); m.focus(); m.click();})()`);
    await until(b, `document.querySelectorAll('dialog.more .row').length > 0`);
    await c("dialog", `document.querySelector('dialog.more').open + ' rows=' + document.querySelectorAll('dialog.more .row').length + ' ' + document.querySelector('dialog.more .count').textContent + ' focus=' + document.activeElement.type`);
    await shot("1m-more-light", false);
    await b.evalJs(`(()=>{const i=document.querySelector('dialog.more input'); i.value=${JSON.stringify(term)}; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(400);
    await c("search", `document.querySelector('dialog.more .count').textContent + ' first=' + document.querySelector('dialog.more .row .k')?.textContent`);
    expect("search", checks.search.includes(term));
    for (let k = 0; k < 2; k++) { // the 1st Escape clears the search field (browser default), the 2nd closes the dialog
      await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await sleep(150);
    }
    await c("dialogClosed", `!document.querySelector('dialog.more') + ' focus=' + (document.activeElement.dataset.more||document.activeElement.tagName)`);
    expect("dialogClosed", /^true focus=path/.test(checks.dialogClosed));
    // escaping: the XSS path renders as text
    await c("escaping", `!document.querySelector('.row img') && [...document.querySelectorAll('.row .k')].some(k=>k.textContent.includes('<img'))`);
    // empty + error states
    await goto(b, url("&p=7d", "1893456000000000")); await settle(); // 2030: nothing yet
    await c("empty", `document.querySelector('.banner')?.textContent + ' / none=' + document.querySelectorAll('.none').length + ' / deltas=' + [...document.querySelectorAll('.delta')].map(d=>d.textContent).join(',')`);
    expect("empty", /No visitors/.test(checks.empty));
    await shot("1m-empty-light", false);
    const failing = await b.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const f = window.fetch; let n = 0;
      window.fetch = (u, o) => String(u).includes("/api/v1/overview") && n++ === 0 ? Promise.resolve(new Response("{}", { status: 503 })) : f(u, o); })()` });
    await goto(b, url()); await until(b, `!!document.querySelector('.banner.error')`);
    await b.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: failing.identifier });
    await c("error", `document.querySelector('.banner.error').textContent`);
    await shot("1m-error-light", false);
    await b.evalJs(`document.querySelector('.banner.error .btn').click()`); await settle();
    await c("retry", `!document.querySelector('.banner.error') && document.querySelectorAll('.list .row').length`);
    expect("retry", checks.retry >= 10);
    // ?v= opens the "Show all" sheet on load; closing it drops v from the URL
    await goto(b, url("&v=ref_host")); await settle();
    await until(b, `document.querySelectorAll('dialog.more .row').length > 0`);
    await c("viewParam", `document.querySelector('#more-h').textContent + ' / ' + location.search`);
    expect("viewParam", /Sources: Referrers/.test(checks.viewParam) && /v=ref_host/.test(checks.viewParam));
    await b.evalJs(`document.querySelector('dialog.more .btn').click()`); await sleep(100);
    await c("viewClosed", `location.search`);
    expect("viewClosed", !/v=/.test(checks.viewClosed));
    await c("partialBar", `document.querySelectorAll('.plot .bar.part').length`);
    expect("partialBar", checks.partialBar === 1);
    // URL state survives reload
    await goto(b, url("&p=30d&f=country:DE&m=pageviews")); await settle();
    await c("fromUrl", `document.querySelector('[data-period="30d"]').getAttribute('aria-pressed') + ' ' + document.querySelector('.chip')?.textContent + ' ' + document.querySelector('#chart-h').textContent`);
    expect("fromUrl", /^true Country.*Germany.* Pageviews per day/.test(checks.fromUrl));
  }
  await c("realtime", `document.querySelector('.live').textContent`);
} catch (e) { fails.push("exception: " + e.message); }
finally { b.close(); }
const errors = b.errors.filter((e) => !/favicon/.test(e));
console.log(JSON.stringify({ ok: !fails.length && !errors.length, data, fails, checks, errors }, null, 1));
process.exit(fails.length || errors.length ? 1 : 0);
