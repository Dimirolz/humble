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
const summary = { cases: cases.length, errors: res.filter((r) => r.error).length, etag_same: same, etag_not_same: notSame, wrong_etag_bad: stale, ms: Date.now() - t0 };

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
  ["/api/v1/overview", { site, have: 5 }], ["/api/v1/list", { site, dim: "city" }], ["/api/v1/list", { site, dim: "path", limit: 0 }],
  ["/api/v1/list", { site, dim: "path", limit: 1001 }], ["/api/v1/list", { site, dim: "path", search: 7 }], ["/api/v1/overview", [1]],
];
let badOk = 0;
for (const [p, b] of bad) if ((await post(p, b)).status === 400) badOk++;
const raw = await fetch(base + "/api/v1/overview", { method: "POST", headers: H, body: "{not json" });
if (raw.status === 400) badOk++;
summary.bad_400 = `${badOk}/${bad.length + 1}`;

console.log(JSON.stringify(summary));
const ok = !summary.errors && !notSame && !stale && badOk === bad.length + 1 && (!summary.query_check || summary.query_check.diffs === 0);
process.exit(ok ? 0 : 1);
