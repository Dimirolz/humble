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
for (const ua of ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0", "python-httpx/0.27", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36"]) {
  got.push(await post(ua, page));
  want.ua++;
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
const ok = d.ua === want.ua && d.nojs === want.nojs && (d.asn ?? 0) === want.asn && d.total === want.ua + want.nojs + want.asn && flushed.ok;
const titled = ov.lists?.path?.rows?.find((r) => r.key === "/bots-check");
console.log(JSON.stringify({ pass: ok && titled?.title === "Bots check", mode, want, dropped: d, accepted: accepted + 1, title: titled?.title ?? null }));
process.exit(ok && titled?.title === "Bots check" ? 0 : 1);
