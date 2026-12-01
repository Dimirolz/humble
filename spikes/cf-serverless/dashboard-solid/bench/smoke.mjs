// Smoke test + phone screenshots of the dashboard against the real API v1 (wrangler dev, test mode: the
// page's clock comes from ?now=). From spikes/dashboard-design (fixtures) points it at a Worker.
//   node bench/smoke.mjs --base http://127.0.0.1:8797/_a/ --now 1744415111454299 [--data 1m|prod] [--search slug]
//        [--site site-a] [--token test-token] [--no-shots]
// 25 checks (+ 15 for v0.5: periods, lazy tabs, drill-down, channels, export, sites) on either dataset: --data 1m expects >= 10 rows per list; prod (scripts/prod-shape.mjs) >= 1; the
// --search term must match a path. Saves shots/<data>-light.png, -dark.png (full page), plus state shots. Prints JSON checks; exit 1 on failure.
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
// (n: a new document every time; the same URL with only #token would be a same-page fragment change)
let nav = 0;
const url = (extra = "", at = now) => `${root}?n=${++nav}${at ? "&now=" + at : ""}${site ? "&site=" + site : ""}${extra}#token=${token}`;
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
  await c("cards", `[...document.querySelectorAll('.list:not(.agents)')].map(l=>(l.querySelector('[role=tab][aria-selected=true]')?.textContent||l.querySelector('h2').textContent)+':'+l.querySelectorAll('.row').length).join(' ')`);
  expect("cards", (checks.cards.match(/:/g) || []).length === 5);
  // v0.6 AI agents: one quiet block under the lists, from the same overview answer (no extra request)
  await c("agents", `(()=>{const a=document.querySelector('[data-agents]'); return a ? a.querySelector('[data-agents-sum]')?.textContent.trim() + ' rows=' + a.querySelectorAll('[data-agent]').length : 'none'})()`);
  expect("agents", /page views? by AI agents/.test(checks.agents));
  if (/rows=[1-9]/.test(checks.agents)) {
    const reqs0 = await b.evalJs(`performance.getEntriesByType('resource').filter(e=>e.name.includes('api/v1/list')).length`);
    await b.evalJs(`document.querySelector('[data-agent]').click()`);
    await until(b, `!!document.querySelector('[data-agent-chip]')`);
    await c("agentPick", `(()=>{const a=document.querySelector('[data-agents]'); return a.querySelector('[data-agent-chip] b').textContent + ' tab=' + a.querySelector('[role=tab][aria-selected=true]').textContent + ' pages=' + a.querySelectorAll('[data-agent-page]').length + ' lists=' + (performance.getEntriesByType('resource').filter(e=>e.name.includes('api/v1/list')).length - ${reqs0})})()`);
    expect("agentPick", /tab=Pages they read pages=[1-9]\d* lists=1$/.test(checks.agentPick));
    await shot(`${data}-agents-light`, false);
    await b.evalJs(`document.querySelector('[data-agent-page]').click()`); await settle();
    await c("agentPage", `location.search + ' chips=' + document.querySelectorAll('.filters .chip, .chips .chip').length + ' pick=' + !!document.querySelector('[data-agent-chip]')`);
    expect("agentPage", /f=path/.test(decodeURIComponent(checks.agentPage)) && /pick=false$/.test(checks.agentPage));
    await goto(b, url()); await settle();
  }
  await c("bars", `document.querySelectorAll('.plot .bar').length`);
  expect("bars", checks.bars === 7);
  // metric switch
  await b.evalJs(`document.querySelector('[data-tile=bounce_rate]').click()`); await sleep(50);
  await c("metric", `document.querySelector('#chart-h').textContent + ' / ' + location.search`);
  expect("metric", /Bounce rate per day/.test(checks.metric) && /m=bounce_rate/.test(checks.metric));
  await b.evalJs(`document.querySelector('[data-tile=visitors]').click()`);
  // reading the chart by keyboard: the big number becomes the bucket's value, its line names the day (no tooltip box)
  await b.evalJs(`document.querySelector('.plot').focus()`);
  await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await sleep(50);
  await c("readKeyboard", `document.querySelector('.answer').innerText.replace(/\\n/g,' / ') + ' on=' + document.querySelectorAll('.plot .col.on').length`);
  expect("readKeyboard", /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/.test(checks.readKeyboard) && /on=1$/.test(checks.readKeyboard));
  await b.evalJs(`document.querySelector('.plot').blur()`); await sleep(50);
  await c("readLetGo", `document.querySelector('.answer .cmp').textContent`);
  expect("readLetGo", /previous 7 days/.test(checks.readLetGo));
  // tabs with arrow keys
  await b.evalJs(`document.querySelector('.list [role=tab][aria-selected=true]').focus()`);
  await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await sleep(50);
  await c("tabKeys", `document.activeElement.textContent + ' selected=' + document.activeElement.getAttribute('aria-selected') + ' first=' + document.querySelector('.list .row')?.dataset.dim`);
  expect("tabKeys", /^Entry selected=true first=entry_page/.test(checks.tabKeys));
  await b.evalJs(`document.querySelector('.list [role=tab]').click()`);
  {
    // click to filter (the first page row), focus kept on the clicked row
    const cc = await b.evalJs(`document.querySelector('.list .row[data-dim=path]').dataset.key`);
    await b.evalJs(`(()=>{const r=document.querySelector('.list .row[data-dim=path]'); r.focus(); r.click();})()`);
    await settle();
    await c("chip", `[...document.querySelectorAll('.chip')].map(x=>x.getAttribute('aria-label')).join(' | ') + ' / ' + location.search`);
    expect("chip", /Remove filter Page: /.test(checks.chip) && checks.chip.includes("f=path%3A" + encodeURIComponent(cc)));
    await c("afterFilter", `document.querySelector('[data-tile=visitors] .v').textContent + ' focus=' + (document.activeElement.dataset.key||document.activeElement.tagName)`);
    expect("afterFilter", checks.afterFilter.endsWith("focus=" + cc));
    await shot(`${data}-filtered-light`, false);
    await c("selRow", `[...document.querySelectorAll('.row.sel')].map(r=>r.dataset.key+' pressed='+r.getAttribute('aria-pressed')).join(',')`);
    expect("selRow", checks.selRow === cc + " pressed=true");
    await b.evalJs(`document.querySelector('.row.sel').click()`); await settle();
    await c("toggleOff", `document.querySelectorAll('.chip').length`);
    expect("toggleOff", checks.toggleOff === 0);
    // drill-down: a country filter turns the Countries list into its cities (fetched with the overview), the
    // keyboard lands on the new chip (the tapped row is gone)
    const ctry = await b.evalJs(`document.querySelector('.list .row[data-dim=country]').dataset.key`);
    await b.evalJs(`(()=>{const r=document.querySelector('.list .row[data-dim=country]'); r.focus(); r.click();})()`); await settle();
    await c("drillCity", `[...document.querySelectorAll('.list h2, .list [role=tab][aria-selected=true]')].map(h=>h.textContent).filter(t=>/Cities/.test(t)).join() + ' rows=' + document.querySelectorAll('.list .row[data-dim=city]').length + ' focus=' + document.activeElement.className + ':' + document.activeElement.dataset.dim + ' ctry=' + ${JSON.stringify(ctry)}`);
    expect("drillCity", /^Cities rows=[1-9]\d* focus=chip:country/.test(checks.drillCity));
    await shot(`${data}-cities-light`, false);
    await b.evalJs(`document.querySelector('.list .row[data-dim=path]').click()`); await settle();
    await c("twoChips", `document.querySelectorAll('.chip').length + ' clearAll=' + !!document.querySelector('.filters .clear')`);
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
    // (a list of <= 10 rows has no "Show all" link: open the sheet by its URL then)
    const hasMore = await b.evalJs(`!!document.querySelector('[data-more=path]')`);
    if (hasMore) await b.evalJs(`(()=>{const m=document.querySelector('[data-more=path]'); m.focus(); m.click();})()`);
    else { await goto(b, url("&p=30d&v=path")); await settle(); }
    await until(b, `document.querySelectorAll('dialog.more .row').length > 0`);
    await c("dialog", `document.querySelector('dialog.more').open + ' rows=' + document.querySelectorAll('dialog.more .row').length + ' ' + document.querySelector('dialog.more .count').textContent + ' focus=' + document.activeElement.type`);
    await shot(`${data}-more-light`, false);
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
    expect("dialogClosed", hasMore ? /^true focus=path/.test(checks.dialogClosed) : /^true/.test(checks.dialogClosed));
    // escaping: the XSS path renders as text
    await c("escaping", `!document.querySelector('.row img') && [...document.querySelectorAll('.row .k')].some(k=>k.textContent.includes('<img'))`);
    // empty + error states
    await goto(b, url("&p=7d", "1893456000000000")); await settle(); // 2030: nothing yet
    await c("empty", `document.querySelector('.banner')?.textContent + ' / none=' + document.querySelectorAll('.none').length + ' / deltas=' + [...document.querySelectorAll('.delta')].map(d=>d.textContent).join(',')`);
    expect("empty", /No visitors/.test(checks.empty));
    await shot(`${data}-empty-light`, false);
    const failing = await b.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const f = window.fetch; let n = 0;
      window.fetch = (u, o) => String(u).includes("/api/v1/overview") && n++ === 0 ? Promise.resolve(new Response("{}", { status: 503 })) : f(u, o); })()` });
    await goto(b, url()); await until(b, `!!document.querySelector('.banner.error')`);
    await b.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: failing.identifier });
    await c("error", `document.querySelector('.banner.error').textContent`);
    await shot(`${data}-error-light`, false);
    await b.evalJs(`document.querySelector('.banner.error .btn').click()`); await settle();
    await c("retry", `!document.querySelector('.banner.error') && document.querySelectorAll('.list .row').length`);
    expect("retry", checks.retry >= (data === "prod" ? 1 : 10));
    // ?v= opens the "Show all" sheet on load; closing it drops v from the URL
    await goto(b, url("&v=ref_host")); await settle();
    await until(b, `document.querySelectorAll('dialog.more .row').length > 0`);
    await c("viewParam", `document.querySelector('#more-h').textContent + ' / ' + location.search`);
    expect("viewParam", /Sources: Referrers/.test(checks.viewParam) && /v=ref_host/.test(checks.viewParam));
    await b.evalJs(`document.querySelector('dialog.more .btn').click()`); await sleep(100);
    await c("viewClosed", `location.search`);
    expect("viewClosed", !/v=/.test(checks.viewClosed));
    // the unfinished day is drawn lighter (bars; a tally of dots has no partial look)
    await c("partialBar", `document.querySelectorAll('.plot .bar.part').length + ' tally=' + document.querySelector('.plot').classList.contains('tally')`);
    expect("partialBar", checks.partialBar === "1 tally=false" || checks.partialBar === "0 tally=true");
    // URL state survives reload
    await goto(b, url("&p=30d&f=country:DE&m=pageviews")); await settle();
    await c("fromUrl", `document.querySelector('[data-period="30d"]').getAttribute('aria-pressed') + ' ' + document.querySelector('.chip')?.textContent + ' ' + document.querySelector('#chart-h').textContent`);
    expect("fromUrl", /^true Country.*Germany.* Pageviews per day/.test(checks.fromUrl));
  }
  await c("realtime", `document.querySelector('.live').textContent`);
  expect("realtime", /\d+ reading now/.test(checks.realtime));
  // the big number is the selected tile's exact value; the reserved filter row keeps the page still on a filter
  await goto(b, url()); await settle();
  await c("hero", `document.querySelector('.answer .v').textContent + ' ' + document.querySelector('.answer .u').textContent + ' / ' + document.querySelector('.answer .cmp').textContent`);
  {
    const y = `Math.round(document.querySelector('.figure').getBoundingClientRect().top + scrollY)`;
    const y0 = await b.evalJs(y);
    await b.evalJs(`document.querySelector('.list .row[data-dim=country]').click()`); await settle();
    checks.noShift = `${y0} -> ${await b.evalJs(y)} chips=${await b.evalJs("document.querySelectorAll('.chip').length")}`;
    expect("noShift", checks.noShift === `${y0} -> ${y0} chips=1`);
  }
  // few readers are counted as dots (the 1%); 1M is a bar chart
  await goto(b, url()); await settle();
  await c("tally", `document.querySelector('.plot').classList.contains('tally') + ' dots=' + document.querySelectorAll('.plot .dots i').length`);
  expect("tally", data === "prod" ? /^true dots=\d+/.test(checks.tally) : checks.tally === "false dots=0");
  // theme switch (footer words)
  await b.evalJs(`document.querySelector('[data-theme=dark]').click()`); await sleep(50);
  await c("theme", `document.documentElement.dataset.mode + ' ' + getComputedStyle(document.body).backgroundColor + ' ' + localStorage.getItem('humble-theme')`);
  expect("theme", checks.theme === "dark rgb(14, 16, 20) dark");
  await b.evalJs(`document.querySelector('[data-theme=auto]').click()`);
  // ---- v0.5 ----
  // the first screen is one API request (the overview); a tab whose list is not in it fetches one list on open
  await goto(b, url("&p=30d")); await settle();
  const apiN = `performance.getEntriesByType('resource').filter(e=>/\\/api\\/v1\\/(overview|list)/.test(e.name)).length`;
  await c("firstReq", apiN);
  expect("firstReq", checks.firstReq === 1);
  const card = (word) => `[...document.querySelectorAll('.list')].find(l=>[...l.querySelectorAll('[role=tab]')].some(t=>t.textContent===${JSON.stringify(word)}))`;
  await b.evalJs(`[...${card("UTM")}.querySelectorAll('[role=tab]')].find(t=>t.textContent==='UTM').click()`); await sleep(50);
  await b.evalJs(`${card("UTM")}.querySelector('[data-sub=utm_medium]').click()`);
  await until(b, `!!${card("UTM")}.querySelector('[data-sub=utm_medium][aria-pressed=true]') && (${card("UTM")}.querySelectorAll('.row[data-dim=utm_medium]').length > 0 || /Nothing in this period/.test(${card("UTM")}.textContent))`);
  await c("lazyTab", `${apiN} + ' rows=' + ${card("UTM")}.querySelectorAll('.row[data-dim=utm_medium]').length`);
  expect("lazyTab", /^2 rows=\d+/.test(checks.lazyTab) && (data === "prod" || !/rows=0/.test(checks.lazyTab)));
  await shot(`${data}-utm-light`, false);
  // channels: the seven names only; a channel row opens its sources (referrers, utm_medium values)
  await b.evalJs(`[...${card("Channels")}.querySelectorAll('[role=tab]')].find(t=>t.textContent==='Channels').click()`); await sleep(80);
  await c("channels", `[...${card("Channels")}.querySelectorAll('.row[data-dim=channel]')].map(r=>r.dataset.key).join(',')`);
  expect("channels", checks.channels.length > 0 && checks.channels.split(",").every((k) => ["Direct", "Search", "Social", "Email", "AI assistants", "Referral", "Paid"].includes(k)));
  const dlHook = `(()=>{ window.__dl=[]; const oc=URL.createObjectURL.bind(URL); URL.createObjectURL=(x)=>{ x.text().then(t=>window.__dl.push(t)); return oc(x); };
    const ck=HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click=function(){ if(this.download){ window.__dlName=this.download; return; } return ck.call(this); }; })()`;
  await b.evalJs(dlHook);
  const nonDirect = await b.evalJs(`[...${card("Channels")}.querySelectorAll('.row[data-dim=channel]')].map(r=>r.dataset.key).find(k=>k!=='Direct') || ''`);
  if (nonDirect) {
    await b.evalJs(`${card("Channels")}.querySelector('.row[data-dim=channel][data-key=${JSON.stringify(nonDirect)}]').click()`);
    await until(b, `document.querySelectorAll('dialog.more .row').length > 0`);
    await c("channelSheet", `document.querySelector('#more-h').textContent + ' rows=' + document.querySelectorAll('dialog.more .row').length + ' chips=' + document.querySelectorAll('.chip').length`);
    expect("channelSheet", checks.channelSheet.startsWith(nonDirect + ": sources rows=") && checks.channelSheet.endsWith("chips=0"));
    await shot(`${data}-channel-light`, false);
    await b.evalJs(`document.querySelector('dialog.more [data-export=csv]').click()`);
    await until(b, `window.__dl.length === 1`);
    await c("exportList", `window.__dlName + ' ' + window.__dl[0].split(/\\r?\\n/)[0] + ' lines=' + window.__dl[0].trim().split(/\\r?\\n/).length`);
    expect("exportList", /\.csv dim,key,visitors,pageviews,events lines=\d+/.test(checks.exportList) && !/lines=1$/.test(checks.exportList));
    await b.evalJs(`document.querySelector('dialog.more .btn').click()`); await sleep(100);
  } else checks.channelSheet = "only Direct";
  // the whole view: totals, previous, both series and every list on screen
  await b.evalJs(`window.__dl=[]; document.querySelector('[data-export=view-csv]').click()`);
  await until(b, `window.__dl.length === 1`);
  await c("exportView", `window.__dlName + ' ' + window.__dl[0].split(/\\r?\\n/)[0] + ' series=' + (window.__dl[0].match(/^series,/mg)||[]).length + ' utm_medium=' + /^list:utm_medium,/m.test(window.__dl[0])`);
  expect("exportView", /^humble-.*\.csv section,key,visitors,pageviews,sessions,bounces,duration_us,events series=30 utm_medium=(true|false)$/.test(checks.exportView));
  await b.evalJs(`window.__dl=[]; document.querySelector('[data-export=view-json]').click()`);
  await until(b, `window.__dl.length === 1`);
  await c("exportJson", `(()=>{const j=JSON.parse(window.__dl[0]); return j.range.from+'..'+j.range.to+' '+j.range.tz+' series='+j.series.length+' lists='+Object.keys(j.lists).length})()`);
  expect("exportJson", /^\d{4}-\d\d-\d\d\.\.\d{4}-\d\d-\d\d \S+ series=30 lists=1[2-9]/.test(checks.exportJson));
  // more periods: 12 months in month buckets, all time (since the first day), a custom range
  await b.evalJs(`document.querySelector('.pmore').click()`); await sleep(50);
  await c("menu", `[...document.querySelectorAll('.pmenu button')].map(x=>x.textContent).join('|')`);
  expect("menu", checks.menu === "Yesterday|90 days|12 months|All time|Custom range…");
  await shot(`${data}-menu-light`, false);
  await b.evalJs(`document.querySelector('.pmenu [data-period="12mo"]').click()`); await settle();
  await c("p12mo", `document.querySelectorAll('.plot .bar').length + ' ' + document.querySelector('#chart-h').textContent + ' / ' + document.querySelector('.pmore').textContent + ' / ' + location.search + ' menu=' + !!document.querySelector('.pmenu')`);
  expect("p12mo", /^12 Visitors per month \/ 12 months/.test(checks.p12mo) && /p=12mo/.test(checks.p12mo) && /menu=false$/.test(checks.p12mo));
  await shot(`${data}-12mo-light`, false);
  await b.evalJs(`document.querySelector('.pmore').click()`); await sleep(50);
  await b.evalJs(`document.querySelector('.pmenu [data-period=all]').click()`); await settle();
  await c("pall", `document.querySelector('.figure').textContent.match(/Since [^.]*?\\d{4}/)?.[0] + ' / ' + document.querySelector('.pmore').textContent`);
  expect("pall", /^Since .*\d{4} \/ All time/.test(checks.pall));
  await b.evalJs(`document.querySelector('.pmore').click()`); await sleep(50);
  await b.evalJs(`document.querySelector('.pmenu [data-period=custom]').click()`); await sleep(50);
  const range = await b.evalJs(`(()=>{const [f,t]=document.querySelectorAll('.custom input[type=date]'); const to=f.max; const d=new Date(to+'T00:00:00Z'); d.setUTCDate(d.getUTCDate()-6);
    const set=(i,v)=>{ Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,v); i.dispatchEvent(new Event('input',{bubbles:true})); };
    set(f,d.toISOString().slice(0,10)); set(t,to); return f.value+'..'+t.value; })()`);
  await shot(`${data}-custom-light`, false);
  await b.evalJs(`document.querySelector('.custom button[type=submit]').click()`); await settle();
  await c("custom", `document.querySelectorAll('.plot .bar').length + ' ' + document.querySelector('.pmore').textContent + ' ' + location.search.replace(/.*?(from=[^&]*&to=[^&]*).*/, '$1') + ' want=' + ${JSON.stringify(range)}`);
  expect("custom", (() => { const m = checks.custom.match(/^7 Custom.* from=(\S+)&to=(\S+) want=(\S+)\.\.(\S+)$/); return !!m && m[1] === m[3] && m[2] === m[4]; })());
  // the site switcher: hidden with one site; switching drops the filters and puts ?site= in the URL
  await c("sites", `document.querySelector('select.site')?.options.length ?? 0`);
  expect("sites", checks.sites !== 1);
  if (checks.sites > 1) {
    await b.evalJs(`(()=>{const s=document.querySelector('select.site'); s.value=s.options[1].value; s.dispatchEvent(new Event('change',{bubbles:true}));})()`); await settle();
    await c("siteSwitch", `location.search.match(/site=([^&]*)/)?.[1] + ' ' + document.querySelector('select.site').value + ' chips=' + document.querySelectorAll('.chip').length`);
    expect("siteSwitch", /^(\S+) \1 chips=0$/.test(checks.siteSwitch));
  }
} catch (e) { fails.push("exception: " + e.message); }
finally { b.close(); }
const errors = b.errors.filter((e) => !/favicon/.test(e));
console.log(JSON.stringify({ ok: !fails.length && !errors.length, data, fails, checks, errors }, null, 1));
process.exit(fails.length || errors.length ? 1 : 0);
