// The API v1 over HTTP (wrangler dev, test mode): every case of scripts/v1-ref.mjs against the Worker.
//   node scripts/v1-http.mjs BASE CASES.json OUT.json [--token test-token] [--query-check]
// Writes OUT.json = [{id, answer|error}] for `v1-ref.mjs compare` (vs Go v3). Also checks, and fails on:
//   - each overview asked again with its etag answers {same: true}, and with a wrong etag gets the data;
//   - --query-check: the same answer assembled by v1-ref from POST /api/query (the case's core queries, the
//     agents' API) equals the v1 answer: the two APIs can't disagree;
//   - bad bodies get 400.
// The cases must use the Worker's TZ (v1-ref gen ... ZONE).
import { readFileSync, writeFileSync } from "node:fs";
import { queriesOf, expectAll, compareAll } from "./v1-ref.mjs";

const [base, casesFile, out, ...rest] = process.argv.slice(2);
const token = rest.includes("--token") ? rest[rest.indexOf("--token") + 1] : "test-token";
const cases = JSON.parse(readFileSync(casesFile, "utf8"));
const H = { authorization: "Bearer " + token, "content-type": "application/json" };
const post = async (path, body) => { const r = await fetch(base + path, { method: "POST", headers: H, body: JSON.stringify(body) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const get = async (path) => { const r = await fetch(base + path, { headers: H }); return { status: r.status, j: await r.json().catch(() => null) }; };

const res = [];
let same = 0, notSame = 0, stale = 0;
const t0 = Date.now();
const pool = async (n, f) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < cases.length) await f(cases[i++]); })); };
await pool(8, async (c) => {
  try {
    let r;
    if (c.kind === "realtime") r = await get(`/api/v1/realtime?site=${encodeURIComponent(c.site)}&now=${c.now}`);
    else r = await post(`/api/v1/${c.kind}`, { ...c.body, site: c.site, now: c.now });
    if (r.status !== 200) { res.push({ id: c.id, error: `HTTP ${r.status} ${JSON.stringify(r.j)}` }); return; }
    if (c.kind === "overview") {
      if (r.j.config?.tz !== c.tz) throw new Error(`case tz ${c.tz} but the Worker's is ${r.j.config?.tz}`);
      const again = await post("/api/v1/overview", { ...c.body, site: c.site, now: c.now, have: r.j.etag });
      if (again.j?.same === true && !again.j.range) same++; else notSame++;
      const wrong = await post("/api/v1/overview", { ...c.body, site: c.site, now: c.now, have: "0000000000000000" });
      if (wrong.j?.same || JSON.stringify(wrong.j?.totals) !== JSON.stringify(r.j.totals)) stale++;
    }
    res.push({ id: c.id, answer: r.j });
  } catch (e) { res.push({ id: c.id, error: String(e.message ?? e) }); }
});
res.sort((a, b) => (a.id < b.id ? -1 : 1));
writeFileSync(out, JSON.stringify(res));
const summary = { cases: cases.length, errors: res.filter((r) => r.error && !r.error.startsWith("HTTP 400")).length, bad_cases: res.filter((r) => r.error?.startsWith("HTTP 400")).length, etag_same: same, etag_not_same: notSame, wrong_etag_bad: stale, ms: Date.now() - t0 };

if (rest.includes("--query-check")) {
  // the agents' API answers the same core queries; v1-ref assembles them into v1 answers
  const rows = [];
  for (const c of cases) {
    const qs = queriesOf(c);
    const r = await post("/api/query", { site: c.site, queries: qs });
    if (r.status !== 200) { for (const q of qs) rows.push({ id: q.id, error: `HTTP ${r.status}` }); continue; }
    r.j.results.forEach((x, i) => rows.push({ id: qs[i].id, rows: x.rows }));
  }
  summary.query_check = compareAll(cases, expectAll(cases, rows), res);
}

// 4xx on bad input, before any DO request
const site = cases[0]?.site ?? "site-a";
const bad = [
  ["/api/v1/overview", { site, period: "1y" }], ["/api/v1/overview", { site, filters: [{ dim: "nope", value: "x" }] }],
  ["/api/v1/overview", { site, filters: [{ dim: "path", value: 1 }] }], ["/api/v1/overview", { site, filters: [{ dim: "path", value: "/" }, { dim: "path", value: "/a" }] }],
  ["/api/v1/overview", { site, have: 5 }], ["/api/v1/list", { site, dim: "nope" }], ["/api/v1/list", { site, dim: "path", limit: 0 }]: custom ranges, granularity, channel parts, filters on channel
  ["/api/v1/overview", { site, from: "2025-03-10" }], ["/api/v1/overview", { site, from: "2025-03-10", to: "2025-03-01" }],
  ["/api/v1/overview", { site, from: "2025-02-30", to: "2025-03-01" }], ["/api/v1/overview", { site, from: "1999-01-01", to: "2025-03-01" }],
  ["/api/v1/overview", { site, from: "2015-01-01", to: "2025-03-01" }], ["/api/v1/overview", { site, period: "7d", from: "2025-03-01", to: "2025-03-02" }],
  ["/api/v1/overview", { site, from: "2025-01-01", to: "2025-03-01", granularity: "hour" }], ["/api/v1/overview", { site, granularity: "year" }],
  ["/api/v1/overview", { site, filters: [{ dim: "channel", value: "Search" }] }], ["/api/v1/list", { site, dim: "path", channel: "Search" }],
  ["/api/v1/list", { site, dim: "channel", channel: "Nope" }],
  ["/api/v1/list", { site, dim: "path", limit: 1001 }], ["/api/v1/list", { site, dim: "path", search: 7 }], ["/api/v1/overview", [1]],
];
let badOk = 0;
for (const [p, b] of bad) if ((await post(p, b)).status === 400) badOk++;
const raw = await fetch(base + "/api/v1/overview", { method: "POST", headers: H, body: "{not json" });
if (raw.status === 400) badOk++;
summary.bad_400 = `${badOk}/${bad.length + 1}`;

// sites: the Worker answers from its config; export: owner token only, and its events add up to the day's totals
const sites = await get("/api/v1/sites");
summary.sites = sites.status === 200 && sites.j.sites?.[0]?.default === true ? sites.j.sites.length : `bad ${sites.status}`;
let exportOk = 0, exportN = 0, exportEvents = 0;
const noTok = await fetch(base + `/api/v1/export?day=2025-03-10&site=${site}`);
const badDay = await fetch(base + `/api/v1/export?day=2025-3-10&site=${site}`, { headers: H });
for (const c of cases.filter((c) => c.kind === "overview").slice(0, 12)) {
  const day = new Date(Math.floor(c.now / 1000) - 86_400_000 * (exportN % 5)).toISOString().slice(0, 10);
  exportN++;
  const r = await fetch(base + `/api/v1/export?day=${day}&site=${encodeURIComponent(c.site)}`, { headers: H });
  const evs = (await r.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  exportEvents += evs.length;
  const o = await post("/api/v1/overview", { site: c.site, now: c.now, from: day, to: day });
  const t = o.j?.totals ?? {};
  if (r.status === 200 && +r.headers.get("x-events") === evs.length && new Set(evs.map((e) => e.visitor)).size === t.visitors
    && evs.filter((e) => e.type === "pageview").length === t.pageviews && evs.filter((e) => e.type === "event").length === t.events
    && evs.every((e, i) => i === 0 || evs[i - 1].ts <= e.ts)) exportOk++;
}
summary.export = { days: `${exportOk}/${exportN}`, events: exportEvents, no_token: noTok.status, bad_day: badDay.status };

console.log(JSON.stringify(summary));
const ok = !summary.errors && !notSame && !stale && badOk === bad.length + 1 && (!summary.query_check || summary.query_check.diffs === 0)
  && typeof summary.sites === "number" && exportOk === exportN && noTok.status === 401 && badDay.status === 400;
process.exit(ok ? 0 : 1);
