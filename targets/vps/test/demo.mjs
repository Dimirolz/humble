// Fills a data directory with an invented blog, for a look at the dashboard and for measurements.
//   node targets/vps/test/demo.mjs DIR [events=20000] [days=60] [site=bread.example] [views]      the owner key is "demo-key"
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "./server.mjs";

const PAGES = [["/", "Bread Notes"], ["/posts/first-sourdough/", "My first sourdough, honestly"], ["/posts/rye-starter/", "A rye starter in five days"], ["/posts/no-knead/", "No-knead bread for busy people"], ["/posts/oven-steam/", "Steam in a home oven"], ["/posts/flour-guide/", "Which flour for which bread"],
  ["/posts/baguette-fail/", "Nine failed baguettes"], ["/about/", "About"], ["/recipes/", "All recipes"], ...Array.from({ length: 30 }, (_, i) => [`/posts/note-${i + 1}/`, `Baking note ${i + 1}`])];
const REFS = ["https://www.google.com/", "https://www.google.com/", "https://www.google.com/", "https://news.ycombinator.com/", "https://duckduckgo.com/", "https://www.reddit.com/", "https://chatgpt.com/", "https://t.co/x", "https://www.bing.com/", "https://sourdough.example.org/links", ...Array(9).fill(null)];
const COUNTRIES = ["US", "US", "US", "DE", "DE", "GB", "FR", "NL", "PL", "GE", "CA", "SE", "IT", "ES", "IN"];
const UA = (os, v) => `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
const UAS = [[UA("Windows NT 10.0; Win64; x64", 142), "desktop"], [UA("Macintosh; Intel Mac OS X 10_15_7", 142), "desktop"], [UA("X11; Linux x86_64", 141), "desktop"], ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "mobile"], ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "mobile"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0", "desktop"], ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36", "mobile"]];

export async function fill(dir, { events = 20000, days = 60, site = "bread.example", port = 8961, bin, tz = "Europe/Berlin", views } = {}) {
  // views: page views per visitor on average (each visitor is a new address); without it about 1.7, some of them on shared addresses
  let r = 7;
  const rnd = () => ((r = (Math.imul(r, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const now = Date.now() * 1000, D = 86_400_000_000;
  const s = await start(port, { dir, bin, token: "demo-key", config: { sites: [site], tz } });
  const H = { authorization: "Bearer demo-key" };
  const ts = Float64Array.from({ length: Math.ceil(events / (views ? views * 1.03 : 1.6)) }, () => {
    for (;;) {
      const back = rnd() * days, hour = (24 - ((back * 24) % 24)) % 24;
      const busy = Math.abs(back - days * 0.4) < 1.2 ? 1 : 0.35; // a day in the news
      if (rnd() < busy * (hour > 6 && hour < 21 ? 1 : 0.3)) return now - back * D;
    }
  }).sort();
  let batch = [], n = 0;
  const send = async () => { if (batch.length) await fetch(s.url + "/api/test/bulk", { method: "POST", headers: H, body: JSON.stringify(batch) }).then((x) => x.json()).then((x) => (n += x.n)); batch = []; };
  for (const [i, t0] of ts.entries()) {
    const [ua, screen] = pick(UAS), ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${views || Math.floor(rnd() * 3) ? i & 255 : 7}`, country = pick(COUNTRIES);
    let ref = pick(REFS);
    const hits = views ? 1 + Math.floor(Math.log(1 - rnd()) / Math.log(1 - 1 / views)) : rnd() < 0.62 ? 1 : 1 + Math.floor(rnd() * 4);
    for (let k = 0, t = t0; k < hits && t < now; k++, t += rnd() * 2.4e8) {
      const [p, title] = PAGES[Math.floor(PAGES.length * rnd() ** 2.6)], tag = k === 0 && rnd() < 0.06 ? "?utm_source=newsletter&utm_medium=email&utm_campaign=december" : "";
      batch.push({ ts: Math.floor(t), ip, country, city: "", ua, body: JSON.stringify({ d: site, u: `https://${site}${p}${tag}`, r: k ? `https://${site}/` : ref, s: screen, t: title }) });
      if (rnd() < 0.03) batch.push({ ts: Math.floor(t + 1e6), ip, country, city: "", ua, body: JSON.stringify({ d: site, u: `https://${site}${p}`, s: screen, n: "newsletter signup" }) });
      ref = null;
    }
    if (batch.length > 4000) await send();
  }
  await send();
  const day = (b) => new Date((now - b * D) / 1000).toISOString().slice(0, 10);
  for (const [b, text] of [[days * 0.4, "On the front page of Hacker News"], [9, "Published: Nine failed baguettes"], [3, "Newsletter no. 12"]]) await fetch(s.url + "/api/v1/annotations", { method: "POST", headers: H, body: JSON.stringify({ date: day(b), text }) });
  for (let i = 0; i < 40; i++) await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": UAS[1][0], "x-test-time": String(Math.floor(now - rnd() * 6 * D)), "x-test-ip": `10.99.0.${i % 9}`, ...(i % 3 ? {} : { "signature-agent": '"https://chatgpt.com"' }) }, body: JSON.stringify({ d: site, u: `https://${site}${pick(PAGES)[0]}`, s: "desktop", w: i % 3 ? 1 : undefined }) });
  for (let more = true; more; ) ({ more } = await (await fetch(s.url + "/api/compact?force=1&steps=500", { method: "POST", headers: H })).json());
  await s.kill();
  return n;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, events, days, site, views] = process.argv.slice(2);
  const t = Date.now(), n = await fill(dir, { events: +(events ?? 20000), days: +(days ?? 60), site, views: views && +views, port: +(process.env.PORT ?? 8961) });
  console.log(`${n} events in ${dir}, ${((Date.now() - t) / 1000).toFixed(1)} s`);
}
