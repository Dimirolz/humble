// Reference for the dashboard API v1, written apart from src/core/v1.ts on purpose: its own local
// date math (Intl parts, a 15-minute search for local midnight), its own buckets and list rules, straight from
// dashboard-solid/CONTRACT.md. It turns v1 cases into core queries (answered by Go v3 or by /api/query) and
// assembles the expected v1 answers from those rows.
//   node scripts/v1-ref.mjs gen CASES.json QUERIES.json n seed [EVENTS.jsonl] [ZONE,ZONE]  cases + their core
//     queries (zones: default 5; a Worker has one configured TZ, so its case set uses that one)
//   node scripts/v1-ref.mjs expect CASES.json ROWS.json EXPECTED.json      rows = [{id, rows|error}] (cforacle oracle)
//   node scripts/v1-ref.mjs compare CASES.json EXPECTED.json ACTUAL.json   actual = [{id, answer|error}]
import { readFileSync, writeFileSync } from "node:fs";

export const DIMS = ["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name"];
const SITES = ["site-a", "site-b", "site-c", "site-d"];
export const ZONES = ["UTC", "America/New_York", "Asia/Tbilisi", "Pacific/Chatham", "Asia/Kolkata"];
// instants (µs) inside 2025-03-01 .. 2025-04-11 (the ev20k data): the end, the US DST day, month ends, early data
const NOWS = ["2025-04-11T20:00:00Z", "2025-03-09T15:17:42Z", "2025-03-20T03:41:00Z", "2025-04-02T11:59:59Z", "2025-03-31T23:50:13Z", "2025-03-05T08:00:00Z", "2025-04-11T23:59:00Z"].map((s) => Date.parse(s) * 1000);
const VALUES = {
  path: ["/section-1", "/", "/section-4", "/nope"], entry_page: ["/", "/section-2"], exit_page: ["/section-1"], ref_host: ["", "google.com", "reddit.com"],
  utm_source: ["", "source-1"], country: ["DE", "US", "GB", ""], browser: ["Chrome", "Safari"], os: ["Android", "Windows"], device: ["mobile", "desktop"], event_name: ["click", "", "signup"],
};
const SEARCH = ["", "", "section", "SECTION-1", "/", "o", "e", "de", "zzz", "Chrome", "-2", "source"];

// ------------------------------------------------------------------------------- local time, the slow way
const parts = new Map();
function fmt(tz) {
  let f = parts.get(tz);
  if (!f) parts.set(tz, (f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })));
  return f;
}
function local(us, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(Math.floor(us / 1000))).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute };
}
const shift = (date, n) => new Date(Date.parse(date + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
/** first instant (15-minute grid in UTC) whose local date is `date` */
function midnight(date, tz) {
  let t = Date.parse(date + "T00:00:00Z") - 15 * 3_600_000;
  while (local(t * 1000, tz).date < date) t += 15 * 60_000;
  return t * 1000;
}

// ------------------------------------------------------------------------------------------- cases
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
}
export function genCases(n = 400, seed = 7, evTs = [], zones = ZONES) {
  const r = rng(seed), pick = (a) => a[Math.floor(r() * a.length)];
  const cases = [];
  for (let i = 0; i < n; i++) {
    const site = pick(SITES), tz = pick(zones), now = pick(NOWS) - Math.floor(r() * 3) * 7_200_000_000;
    const period = pick(["today", "7d", "30d"]);
    const filters = [];
    const kind = i % 10 < 6 ? "overview" : i % 10 < 9 ? "list" : "realtime";
    const nf = kind === "list" ? pick([0, 0, 1]) : pick([0, 0, 1, 1, 1, 2, 3]);
    for (const d of [...DIMS].sort(() => r() - 0.5).slice(0, nf)) filters.push({ dim: d, value: pick(VALUES[d]) });
    const body = kind === "realtime" ? {} : { period, filters };
    if (kind === "list") Object.assign(body, { dim: pick(DIMS), limit: pick([1, 5, 10, 200, 1000]), search: pick(SEARCH) });
    // realtime: mostly a few minutes after a real event (the 5-minute window has data)
    const own = evTs.filter((e) => e.site === site);
    const at = kind === "realtime" && own.length && r() < 0.8 ? pick(own).ts + Math.floor(r() * 240e6) : now;
    cases.push({ id: "v" + String(i).padStart(3, "0"), site, tz, now: at, kind, body });
  }
  return cases;
}

// --------------------------------------------------------------------------------- the core queries
const filt = (b) => (b.filters ?? []).map((f) => ({ dim: f.dim, op: "eq", values: [f.value] }));
function span(c) {
  const today = local(c.now, c.tz).date;
  const n = { today: 1, "7d": 7, "30d": 30 }[c.body.period];
  const from = shift(today, 1 - n), prevFrom = shift(from, -n);
  const elapsed = Math.floor((c.now - midnight(today, c.tz)) / 300e6) * 300e6;
  const fromUs = midnight(from, c.tz);
  return { today, n, from, prevFrom, fromUs, toUs: midnight(shift(today, 1), c.tz), prevFromUs: midnight(prevFrom, c.tz), clipUs: Math.min(fromUs, midnight(shift(today, -n), c.tz) + elapsed) };
}
export function queriesOf(c) {
  const id = (k) => `${c.id}|${k}`;
  if (c.kind === "realtime") {
    const w = { site: c.site, from: c.now - 300e6, to: c.now + 60e6, tz: "UTC" };
    return [{ ...w, id: id("rt") }, { ...w, id: id("rtp"), group_by: "path", limit: 5 }];
  }
  const s = span(c), b = { site: c.site, tz: c.tz, filters: filt(c.body) };
  const g = c.body.period === "today" ? "time:hour" : "time:day";
  const list = (d) => ({ ...b, id: id("l:" + d), from: s.fromUs, to: s.toUs, group_by: d, order_by: d === "event_name" ? "events" : "visitors" });
  if (c.kind === "list") return [list(c.body.dim)];
  return [
    { ...b, id: id("t"), from: s.fromUs, to: s.toUs },
    { ...b, id: id("s"), from: s.fromUs, to: s.toUs, group_by: g },
    { ...b, id: id("p"), from: s.prevFromUs, to: s.clipUs },
    { ...b, id: id("ps"), from: s.prevFromUs, to: s.fromUs, group_by: g },
    ...DIMS.map(list),
  ];
}

// ------------------------------------------------------------------------------------- expected answers
const M = ["visitors", "pageviews", "sessions", "bounces", "duration_us", "events"];
const sums = (r) => Object.fromEntries(M.map((m) => [m, r?.[m] ?? 0]));
const row = (r) => ({ key: r.key, visitors: r.visitors, pageviews: r.pageviews, events: r.events });
function points(first, n, hourly, rows) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = shift(first, i);
    for (let h = 0; h < (hourly ? 24 : 1); h++) {
      const t = `${d}T${String(h).padStart(2, "0")}:00`;
      const p = { t, ...sums(null) };
      for (const r of rows) if (r.key.slice(0, 13) === t.slice(0, 13)) for (const m of M) p[m] += r[m];
      out.push(p);
    }
  }
  return out;
}
function listPage(dim, rows, limit, search = "") {
  let rs = rows.filter((r) => !(dim === "event_name" && r.key === ""));
  if (search) rs = rs.filter((r) => r.key.toLowerCase().indexOf(search.toLowerCase()) >= 0);
  return { rows: rs.slice(0, limit).map(row), total: rs.length };
}
export function expectOf(c, get) {
  const id = (k) => `${c.id}|${k}`;
  if (c.kind === "realtime") return { visitors: get(id("rt"))[0]?.visitors ?? 0, pages: get(id("rtp")).map(row) };
  if (c.kind === "list") return listPage(c.body.dim, get(id("l:" + c.body.dim)), c.body.limit, c.body.search);
  const s = span(c), hourly = c.body.period === "today";
  return {
    range: { from: s.from, to: s.today, prevFrom: s.prevFrom, prevTo: shift(s.from, -1), granularity: hourly ? "hour" : "day", partial: true },
    totals: sums(get(id("t"))[0]), prev: sums(get(id("p"))[0]),
    series: points(s.from, s.n, hourly, get(id("s"))), prevSeries: points(s.prevFrom, s.n, hourly, get(id("ps"))),
    lists: Object.fromEntries(DIMS.map((d) => [d, listPage(d, get(id("l:" + d)), 10)])),
  };
}
/** the parts of an answer the contract fixes (etag, config, realtime riders and stats are not compared) */
// page titles (v0.5) come from the DO's side table, not from the queries: compared without them (scripts/side-test.ts checks them)
const untitled = (rows) => rows?.map(({ title, ...r }) => r);
export function canon(kind, a) {
  if (!a || a.error) return a;
  if (kind === "overview") return { range: a.range, totals: a.totals, prev: a.prev, series: a.series, prevSeries: a.prevSeries, lists: a.lists && Object.fromEntries(Object.entries(a.lists).map(([k, l]) => [k, { ...l, rows: untitled(l.rows) }])) };
  if (kind === "list") return { rows: untitled(a.rows), total: a.total };
  return { visitors: a.visitors, pages: untitled(a.pages) };
}
export function expectAll(cases, results) {
  const by = new Map(results.map((r) => [r.id, r]));
  return cases.map((c) => {
    const errs = [];
    const get = (id) => {
      const r = by.get(id);
      if (!r || r.error) errs.push(id + ": " + (r?.error ?? "missing"));
      return (r?.rows ?? []).map((x) => ({ ...x, key: x.key ?? "" }));
    };
    const e = expectOf(c, get);
    return errs.length ? { id: c.id, error: errs[0] } : { id: c.id, answer: e };
  });
}
export function compareAll(cases, expected, actual) {
  const kind = new Map(cases.map((c) => [c.id, c.kind]));
  const act = new Map(actual.map((a) => [a.id, a]));
  const diffs = [];
  for (const e of expected) {
    const a = act.get(e.id);
    const ej = JSON.stringify(e.error ? { error: true } : canon(kind.get(e.id), e.answer));
    const aj = JSON.stringify(!a ? null : a.error ? { error: true } : canon(kind.get(e.id), a.answer));
    if (ej !== aj) diffs.push({ id: e.id, expected: ej.slice(0, 300), actual: aj.slice(0, 300) });
  }
  return { cases: expected.length, diffs: diffs.length, first: diffs.slice(0, 3) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, a, b, c, d] = process.argv.slice(2);
  const rd = (f) => JSON.parse(readFileSync(f, "utf8"));
  if (cmd === "gen") {
    const ev = process.argv[7] ? readFileSync(process.argv[7], "utf8").split("\n").filter(Boolean).map((l) => { const j = JSON.parse(l); return { ts: j.ts, site: JSON.parse(j.body).d }; }) : [];
    const cases = genCases(c ? +c : 400, d ? +d : 7, ev, process.argv[8] ? process.argv[8].split(",") : ZONES);
    writeFileSync(a, JSON.stringify(cases));
    writeFileSync(b, JSON.stringify(cases.flatMap(queriesOf)));
    console.log(JSON.stringify({ cases: cases.length, queries: cases.flatMap(queriesOf).length }));
  } else if (cmd === "expect") {
    writeFileSync(c, JSON.stringify(expectAll(rd(a), rd(b))));
  } else if (cmd === "compare") {
    const r = compareAll(rd(a), rd(b), rd(c));
    console.log(JSON.stringify(r));
    process.exit(r.diffs ? 1 : 0);
  } else {
    console.error("usage: v1-ref.mjs gen|expect|compare ...");
    process.exit(2);
  }
}
