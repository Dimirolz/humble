// Bot filtering v2 through a test-mode Worker: bot UAs, hits without the screen class,
// cloud / hosting / relay ASNs (X-Test-ASN stands in for request.cf.asn), then accepted events that carry
// the isolate's drop batch to the DO; the overview's `dropped` rider must count exactly what was dropped.
// Run it last on a Worker (it adds events to SITE).
//   node scripts/bots-http.mjs URL SITE NOW_US [BOT_ASN mode the Worker runs with: cloud]
const [url, site, nowArg, mode = "cloud"] = process.argv.slice(2);
const now = +nowArg;
const H = { authorization: "Bearer test-token" };
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
let n = 0;
const post = async (ua, body, asn = 0) => {
  const r = await fetch(url + "/api/event", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": ua, "x-test-time": String(now - 60_000_000 + n), "x-test-ip": "2001:db8::" + (n++).toString(16), "x-test-asn": String(asn) } });
  return r.json();
};
const page = { d: site, u: `https://${site}/bots-check/`, s: "desktop" };
const want = { ua: 0, nojs: 0, asn: 0 };
const got = [];
// v0.6: listed bots get a named counter (ua/<id>); a hit that ran the tracker from an agent is an AI agent instead
const NAMED = { "ua/googlebot": 1, "ua/gptbot": 1, "ua/python-httpx": 1, "ua/chatgpt-user": 1 };
for (const [ua, body] of [["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", page], ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", page],
  ["python-httpx/0.27", page], ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0", { d: site, u: page.u }], ["Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 SomeUnlistedBot/1.0", page]]) {
  got.push(await post(ua, body));
  want.ua++;
}
const agents = [];
for (const [ua, body, sig] of [["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0", page], ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36", { ...page, w: 1 }],
  [CHROME, { ...page, w: 1 }], [CHROME, page, '"https://chatgpt.com"']]) {
  const r = await fetch(url + "/api/event", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": ua, "x-test-time": String(now - 60_000_000 + n), "x-test-ip": "2001:db8::" + (n++).toString(16), "x-test-asn": "16509", ...(sig ? { "signature-agent": sig } : {}) } });
  agents.push((await r.json()).agent ?? null); // an agent in AWS is still an agent: the ASN rule is for the rest
}
for (let i = 0; i < 3; i++) {
  got.push(await post(CHROME, { d: site, u: `https://${site}/bots-check/` }));
  want.nojs++;
}
for (const [asn, dropped] of [[16509, true], [396982, true], [8075, true], [24940, mode === "strict"], [9009, mode === "strict"], [13335, false], [36183, false], [15169, false]]) {
  const r = await post(CHROME, page, asn);
  got.push(r);
  if (dropped) want.asn++;
  if (dropped === !!r.ok) throw new Error(`ASN ${asn}: expected ${dropped ? "dropped" : "accepted"}, got ${JSON.stringify(r)}`);
}
const accepted = got.filter((r) => r.ok).length;
const flushed = await post(CHROME, { ...page, t: "Bots check" }); // carries the batch
const ov = await (await fetch(url + "/api/v1/overview", { method: "POST", headers: H, body: JSON.stringify({ period: "today", now, site }) })).json();
const d = ov.dropped?.today ?? {};
const named = Object.entries(NAMED).every(([k, v]) => d[k] === v) && !Object.keys(d).some((k) => k.includes("/") && !(k in NAMED));
// the agents' hits on this page (cut by a path filter: an earlier replay may have left agents on other pages of SITE)
const ovp = await (await fetch(url + "/api/v1/overview", { method: "POST", headers: H, body: JSON.stringify({ period: "today", now, site, filters: [{ dim: "path", value: "/bots-check" }] }) })).json();
const agentsOk = JSON.stringify(agents) === JSON.stringify(["chatgpt-user", "headlesschrome", "webdriver", "chatgpt"]) && ovp.agents?.hits === 4;
const ok = d.ua === want.ua && d.nojs === want.nojs && (d.asn ?? 0) === want.asn && d.total === want.ua + want.nojs + want.asn && flushed.ok && named && agentsOk;
const titled = ov.lists?.path?.rows?.find((r) => r.key === "/bots-check");
const humans = titled?.pageviews === accepted + 1; // the agents' 4 hits on the same page are not in it
console.log(JSON.stringify({ pass: ok && humans && titled?.title === "Bots check", mode, want, dropped: d, named, agents, agent_hits: ovp.agents?.hits, human_pageviews: titled?.pageviews ?? null, accepted: accepted + 1, title: titled?.title ?? null }));
process.exit(ok && humans && titled?.title === "Bots check" ? 0 : 1);
