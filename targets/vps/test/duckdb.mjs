// humble and DuckDB over the same year of invented traffic: the same dashboard, equal answers first, then the time.
//   HUMBLE_BIN=… DUCKDB=/path/to/duckdb node targets/vps/test/duckdb.mjs DIR [events=1000000] [reps=5]
// ONLY=humble or ONLY=duckdb times one of them. PORT: humble's, 8983 if not given.
// DIR keeps the data for another run: humble's directory, its raw Parquet export, and DuckDB's own table made from it.
// DuckDB gets each visit worked out in advance (its views, length, first and last page in every row), numbers for the
// visitors and visits, ENUMs for all texts, rows ordered by day and visitor, and only the columns the dashboard shows.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { start } from "./server.mjs";

const dir = process.argv[2], N = +(process.argv[3] ?? 1e6), REPS = +(process.argv[4] ?? 5), DUCK = process.env.DUCKDB ?? "duckdb";
const D = 86_400_000_000, DAYS = 365, SITE = "bread.example", TZ = "Europe/Berlin", H = { authorization: "Bearer demo-key", "content-type": "application/json" };
const NOW = Date.UTC(2026, 10, 30, 23) * 1000 - 1; // the last moment of 30 November in Berlin: the year ends with a whole day
const P = (f) => join(dir, f), secs = (t) => ((performance.now() - t) / 1000).toFixed(1) + " s", median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const size = (d) => readdirSync(d, { withFileTypes: true }).reduce((n, f) => n + (f.isDirectory() ? size(join(d, f.name)) : statSync(join(d, f.name)).size), 0);
/** humble's files without those that packing has replaced: they stay for 15 more minutes */
const live = () => size(P("humble")) - JSON.parse(readFileSync(P(`humble/sites/${SITE}/manifest`), "utf8").split("\n")[1]).trash.reduce((n, [k]) => n + (statSync(P(`humble/sites/${SITE}/${k}`), { throwIfNoEntry: false })?.size ?? 0), 0);
const mb = (n) => (n / 1e6).toFixed(0) + " MB", hwm = (pid) => +/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1] * 1024;
const cpus = readFileSync("/sys/fs/cgroup/cpuset.cpus.effective", "utf8").trim().split(",").flatMap((r) => { const [a, b = a] = r.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
const serve = (o) => start(+(process.env.PORT ?? 8983), { dir: P("humble"), token: "demo-key", config: { sites: [SITE], tz: TZ }, ...o });
mkdirSync(dir, { recursive: true });

// ---- the year: 3,000 pages, 800 linking sites, 120 countries, 60 browser versions; visits of 1 to 9 pages
let seed = 7;
const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const zipf = (n) => Math.min(n - 1, Math.floor(n ** rnd()) - 1); // the k-th is about 1/k as frequent as the first
const UAS = Array.from({ length: 60 }, (_, i) => { const v = 142 - Math.floor(i / 6); return [
  [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`, "desktop"], [`Mozilla/5.0 (iPhone; CPU iPhone OS ${18 - Math.floor(i / 24)}_${i % 5} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${18 - Math.floor(i / 24)}.${i % 5} Mobile/15E148 Safari/604.1`, "mobile"],
  [`Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Mobile Safari/537.36`, "mobile"], [`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`, "desktop"],
  [`Mozilla/5.0 (X11; Linux x86_64; rv:${v - 10}.0) Gecko/20100101 Firefox/${v - 10}.0`, "desktop"], [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36 Edg/${v}.0.0.0`, "desktop"]][i % 6]; });
const CC = [..."ABCDEFGHIJKL"].flatMap((a) => [..."ABCDEFGHIJ"].map((b) => a + b)), WORDS = "bread rye oven flour salt crumb crust dough starter sourdough bagel loaf".split(" ");
const PAGE = Array.from({ length: 3000 }, (_, i) => (i ? `/posts/${WORDS[i % 12]}-${WORDS[(i * 7 + 3) % 12]}-${i}/` : "/"));
async function fill() {
  const s = await serve(), t0 = performance.now();
  let batch = [], n = 0, json = 0;
  const send = async () => { const r = await (await fetch(s.url + "/api/test/bulk", { method: "POST", headers: H, body: JSON.stringify(batch) })).json(); if (!r.ok) throw new Error(JSON.stringify(r)); n += r.n, (batch = []); };
  for (let d = 0; d < DAYS; d++) {
    const from = NOW + 1 - (DAYS - d) * D, visits = Math.round(N / DAYS / 2.02 * (d % 7 < 2 ? 0.7 : 1.12)), day = [];
    for (let i = 0; i < visits; i++) {
      const [ua, s] = UAS[zipf(60)], who = rnd() < 0.15 ? Math.floor(rnd() * i) : i, ip = `10.${who >> 16}.${(who >> 8) & 255}.${who & 255}`, country = CC[zipf(120)];
      const hour = 24 * ((rnd() + rnd()) / 2), hits = rnd() < 0.6 ? 1 : 1 + zipf(9) + 1;
      let t = from + hour * 3.6e9, ref = rnd() < 0.55 ? null : `https://${["www.google.com", "news.ycombinator.com", "duckduckgo.com"][zipf(4)] ?? `site-${zipf(800)}.example`}/`;
      for (let k = 0; k < hits && t < from + D; k++, t += 5e6 + rnd() * 3e8) {
        const p = PAGE[zipf(3000)], tag = !k && rnd() < 0.08 ? `?utm_source=letter-${zipf(30)}&utm_medium=email&utm_campaign=issue-${zipf(60)}` : "";
        const add = (ts, o) => { const body = JSON.stringify({ d: SITE, u: `https://${SITE}${p}${tag}`, r: ref, s, ...o }); json += body.length, day.push({ ts: Math.floor(ts), ip, country, city: "", ua, body }); };
        add(t, { t: `About ${p}` });
        if (rnd() < 0.04) add(t + 1e6, { n: `event ${zipf(8)}` });
        ref = `https://${SITE}/`;
      }
    }
    day.sort((a, b) => a.ts - b.ts);
    for (const e of day) { batch.push(e); if (batch.length === 5000) await send(); }
    if (d % 30 === 0) console.log(`  day ${d}: ${n} events, ${secs(t0)}`);
  }
  await send();
  // packed; then without the salts, as three days later: the days forget the visitors' ids
  for (const now of [NOW + D, NOW + 5 * D]) {
    await fetch(`${s.url}/api/test/salts?now=${now}`, { method: "POST", headers: H });
    for (let more = true; more; ) ({ more } = await (await fetch(`${s.url}/api/compact?force=1&steps=500&now=${now}`, { method: "POST", headers: H })).json());
  }
  await s.kill("SIGTERM");
  writeFileSync(P("info.json"), JSON.stringify({ events: n, json, fill: secs(t0) }));
}
if (!existsSync(P("info.json"))) await fill();
const info = JSON.parse(readFileSync(P("info.json"), "utf8"));

const duck = (sql, args = []) => execFileSync(DUCK, ["-no-init", "-noheader", "-list", ...args, P("duck.db")], { input: sql, maxBuffer: 1 << 28, env: { ...process.env, AI_AGENT: "" } }).toString();
const TEXT = ["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name", "host"];
if (process.env.ONLY !== "humble" && !existsSync(P("duck.db"))) {
  mkdirSync(P("pq"), { recursive: true });
  const s = await serve();
  for (let d = -1; d <= DAYS; d++) {
    const day = new Date((NOW - d * D) / 1000).toISOString().slice(0, 10), r = await fetch(`${s.url}/api/v1/raw/${SITE}/${day}.parquet?now=${NOW + D}`, { headers: H });
    if (r.ok) writeFileSync(P(`pq/${day}.parquet`), Buffer.from(await r.arrayBuffer()));
    else if (r.status !== 404) throw new Error(`${day}: ${r.status} ${await r.text()}`);
  }
  await s.kill();
  const t = performance.now(), page = `type = 'pageview'`;
  duck(`CREATE TEMP TABLE e AS SELECT epoch_us(time) ts, (${page})::UTINYINT pv, dense_rank() OVER (ORDER BY epoch_us(time) // ${D}, visitor)::INTEGER vid, dense_rank() OVER (ORDER BY epoch_us(time) // ${D}, visitor, session)::INTEGER sid,
      ${TEXT.filter((c) => !/entry|exit/.test(c)).map((c) => `coalesce(${c}, '') ${c}`).join(", ")} FROM read_parquet('${P("pq")}/*.parquet');
    CREATE TEMP TABLE s AS SELECT sid, sum(pv)::INTEGER s_pv, max(ts) - min(ts) s_dur, coalesce(arg_min(path, ts) FILTER (pv = 1), '') entry_page, coalesce(arg_max(path, ts) FILTER (pv = 1), '') exit_page FROM e GROUP BY sid;
    ${TEXT.map((c) => `CREATE TYPE t_${c} AS ENUM (SELECT DISTINCT ${c} v FROM ${/entry|exit/.test(c) ? "s" : "e"} ORDER BY v);`).join("\n")}
    CREATE TABLE ev AS SELECT ts, pv, vid, sid, s_pv, s_dur, ${TEXT.map((c) => `${c}::t_${c} ${c}`).join(", ")} FROM e JOIN s USING (sid) ORDER BY ts // ${D}, vid, ts;
    CHECKPOINT;`);
  console.log(`DuckDB's table made in ${secs(t)}`);
}

// ---- the dashboard in SQL. A visitor is new every UTC day, so counting them is count(DISTINCT vid)
const local = "(ts + CASE WHEN ts < 1774746000000000 OR ts >= 1792890000000000 THEN 3600000000 ELSE 7200000000 END)"; // Berlin: +1 h, from 2026-03-29 to 10-25 +2 h
const visits = (g, w) => `SELECT ${g} g, count(DISTINCT vid) FILTER (n > 0), sum(n)::BIGINT, count(*) FILTER (n > 0), count(*) FILTER (n > 0 AND s_pv = 1), coalesce(sum(s_dur) FILTER (n > 0), 0)::BIGINT, sum(m)::BIGINT FROM
  (SELECT ${g === "0" ? "" : `${local} // ${D} d, `} sid, any_value(vid) vid, any_value(s_pv) s_pv, any_value(s_dur) s_dur, sum(pv) n, count(*) - sum(pv) m FROM ev WHERE ${w} GROUP BY ALL) GROUP BY g ORDER BY g;`;
const by = (c) => (c === "event_name" ? "m DESC, k" : "v DESC, k");
// three ways to make the eleven lists; the fastest counts. humble also makes the list of channels, its own summary: not asked of DuckDB
const LISTS = {
  "a query per list": (w) => TEXT.map((c) => `SELECT '${c}', k, v, n, m, count(*) OVER () FROM (SELECT ${c}::VARCHAR k, count(DISTINCT vid) FILTER (pv = 1) v, sum(pv)::BIGINT n, count(*) - sum(pv)::BIGINT m FROM ev WHERE ${w}${c === "event_name" ? " AND event_name <> ''" : ""} GROUP BY ${c}) ORDER BY ${by(c)} LIMIT 10;`).join("\n"),
  "visitors first": (w) => TEXT.map((c) => `SELECT '${c}', k, v, n, m, count(*) OVER () FROM (SELECT ${c}::VARCHAR k, count(*) FILTER (n > 0) v, sum(n)::BIGINT n, sum(m)::BIGINT m FROM (SELECT ${c}, vid, sum(pv) n, count(*) - sum(pv) m FROM ev WHERE ${w}${c === "event_name" ? " AND event_name <> ''" : ""} GROUP BY ${c}, vid) GROUP BY ${c}) ORDER BY ${by(c)} LIMIT 10;`).join("\n"),
  "one scan (GROUPING SETS)": (w) => `WITH g AS MATERIALIZED (SELECT ${TEXT.map((c) => `grouping(${c}) g_${c}, ${c}`).join(", ")}, count(DISTINCT vid) FILTER (pv = 1) v, sum(pv)::BIGINT n, count(*) - sum(pv)::BIGINT m FROM ev WHERE ${w} GROUP BY GROUPING SETS (${TEXT.map((c) => `(${c})`).join(", ")}))
    ${TEXT.map((c) => `(SELECT '${c}', ${c}::VARCHAR k, v, n, m, count(*) OVER () FROM g WHERE g_${c} = 0${c === "event_name" ? " AND event_name <> ''" : ""} ORDER BY ${by(c)} LIMIT 10)`).join(" UNION ALL ")};`,
};
const CASES = [["30 days", { period: "30d" }], ["30 days, one country", { period: "30d", filters: [{ dim: "country", value: "AC" }] }], ["12 months", { period: "12mo" }]];
const midnight = (day) => { const t = Date.parse(day + "T00:00Z") * 1000; return t - (t < 1774746000000000 || t > 1792890000000000 ? 3.6e9 : 7.2e9); };
function sql(r, body, lists) {
  const f = (body.filters ?? []).map((x) => ` AND ${x.dim} = '${x.value}'`).join(""), w = (a, b) => `ts >= ${a} AND ts < ${b}${f}`, a = midnight(r.from), b = NOW + 1, c = midnight(r.prevFrom);
  return [visits("0", w(a, b)), visits("d", w(a, b)), visits("0", w(c, a)), visits("d", w(c, a)), LISTS[lists](w(a, b))].join("\n");
}
const post = (s, body) => fetch(`${s.url}/api/v1/overview?now=${NOW}`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.text());

// ---- equal answers, else no times
const M = ["visitors", "pageviews", "sessions", "bounces", "duration_us", "events"], zero = [0, 0, 0, 0, 0, 0];
let s, bad = 0, numbers = 0;
const ranges = [];
if (process.env.ONLY !== "humble") for (const [name, body] of (s = await serve(), CASES)) {
  const o = JSON.parse(await post(s, body)), r = (ranges.push(o.range), o.range);
  for (const way in LISTS) {
    const f = (body.filters ?? []).length, out = duck([".mode json", sql(r, body, way)].join("\n")).trim();
    const sets = []; // one JSON array per statement; an empty result prints [] or nothing
    let depth = 0, from = 0, str = false;
    for (let i = 0; i < out.length; i++) { const c = out[i]; if (str) { if (c === "\\") i++; else if (c === '"') str = false; continue; } if (c === '"') str = true; else if (c === "[" && !depth++) from = i; else if (c === "]" && !--depth) sets.push(JSON.parse(out.slice(from, i + 1)).map(Object.values)); }
    const eq = (what, a, b) => { numbers += a.length; if (JSON.stringify(a) !== JSON.stringify(b)) bad++, console.log(`DIFFERENT ${name}, ${way}, ${what}\n  humble ${JSON.stringify(a).slice(0, 300)}\n  DuckDB ${JSON.stringify(b).slice(0, 300)}`); };
    const m = (x) => M.map((k) => x[k]), days = (rows) => rows.map((x) => x.slice(1).map(Number)), sum = (l) => l.reduce((a, b) => a.map((x, i) => x + b[i]), zero);
    const [t, ser, pt, pser] = sets.filter((x) => !x.length || typeof x[0][0] === "number");
    eq("totals", m(o.totals), days(t)[0]), eq("previous totals", m(o.prev), days(pt)[0] ?? zero);
    eq("series", o.range.granularity === "day" ? o.series.map(m).filter((x) => x.some(Boolean)).flat() : sum(o.series.map(m)), o.range.granularity === "day" ? days(ser).flat() : sum(days(ser))), eq("previous series", sum(o.prevSeries.map(m)), sum(days(pser)));
    const rows = sets.flat().filter((x) => typeof x[0] === "string");
    for (const c of TEXT) { const l = rows.filter((x) => x[0] === c); eq(c, [o.lists[c].total, ...o.lists[c].rows.flatMap((x) => [x.key, x.visitors, x.pageviews, x.events])], [Number(l[0]?.[5] ?? 0), ...l.flatMap((x) => [x[1], ...x.slice(2, 5).map(Number)])]); }
  }
}
await s?.kill("SIGTERM");
console.log(`${info.events} events; humble ${mb(live())}${process.env.ONLY === "humble" ? "" : `, DuckDB ${mb(statSync(P("duck.db")).size)}, Parquet ${mb(size(P("pq")))}`}, the tracker's JSON ${mb(info.json)}; loaded in ${info.fill}`);
if (process.env.ONLY !== "humble") console.log(bad ? `${bad} answers differ` : `equal answers: ${numbers} values compared`);
if (bad) process.exit(1);

// ---- the time: humble over HTTP with a new view before every question; DuckDB in one open process. One warm-up each
const pin = (pid, l) => execFileSync("taskset", ["-acp", l.join(","), String(pid)]);
if (process.env.ONLY !== "duckdb") {
  cpSync(P("humble"), P("timed"), { recursive: true }); // the new views go into a copy
  const t0 = performance.now();
  s = await serve({ dir: P("timed"), cpus: cpus.slice(0, 1) });
  console.log(`humble: open and answering in ${(performance.now() - t0).toFixed(0)} ms`), pin(process.pid, cpus.slice(1));
  for (const [name, body] of CASES) {
    const all = [];
    for (let i = 0; i <= REPS; i++) {
      await fetch(s.url + "/api/event", { method: "POST", headers: { "user-agent": UAS[0][0], "x-test-time": String(NOW - 1e6), "x-test-ip": "10.200.0.1" }, body: JSON.stringify({ d: SITE, u: `https://${SITE}/`, s: "desktop" }) });
      const t = performance.now(); await post(s, body), all.push(performance.now() - t);
    }
    console.log(`humble, 1 core, ${name}: median ${median(all.slice(1)).toFixed(0)} ms (first ${all[0].toFixed(0)} ms)`);
  }
  console.log(`humble, memory at the peak: ${mb(hwm(s.child.pid))}`), await s.kill("SIGTERM"), rmSync(P("timed"), { recursive: true });
}
pin(process.pid, cpus);
if (process.env.ONLY !== "humble") for (const threads of [1, cpus.length]) for (const way in LISTS) {
  const d = spawn("taskset", ["-c", cpus.slice(0, threads).join(","), DUCK, "-no-init", "-readonly", "-csv", "-noheader", P("duck.db")], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, AI_AGENT: "" } });
  let out = "", wake;
  d.stdout.on("data", (x) => { out += x; if (out.includes("<done>")) wake(); });
  const ask = (q) => new Promise((r) => { out = "", (wake = r), d.stdin.write(q + "\nSELECT '<done>';\n"); });
  await ask(`SET threads = ${threads};`);
  for (const [i, [name, body]] of CASES.entries()) {
    const all = [], q = sql(ranges[i], body, way);
    for (let k = 0; k <= (body.period === "12mo" ? Math.min(REPS, 3) : REPS); k++) { const t = performance.now(); await ask(q), all.push(performance.now() - t); }
    console.log(`DuckDB, ${threads} thread${threads > 1 ? "s" : ""}, ${way}, ${name}: median ${median(all.slice(1)).toFixed(0)} ms`);
  }
  console.log(`DuckDB, ${threads} thread${threads > 1 ? "s" : ""}, ${way}, memory at the peak: ${mb(hwm(d.pid))}`), d.stdin.end();
  await new Promise((r) => d.on("exit", r));
}
