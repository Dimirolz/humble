// The differential test: one invented event stream and then the same requests go to two products; every answer must be equal
// but for the differences listed in `same`.
//   node targets/vps/test/diff.mjs [--requests 1500] [--events 30000] [--seed 1] [--worker] [--root DIR] [--record FILE | --replay FILE]
// One side is the VPS binary, or with --worker this checkout's Worker (in a local `wrangler dev`). The other is this
// checkout's Worker, or with --root the one of another checkout.
// --record keeps the answers of the other side in FILE, --replay compares with them (test/data/v0.7.0: what 0.7.0 answered).
// Build first: npm run build; node targets/vps/gen.mjs; cargo build.
import { spawn } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { start } from "./server.mjs";

const opt = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
const N = +opt("events", 30000), R = +opt("requests", 1500), SEED = +opt("seed", 1), RECORD = opt("record"), REPLAY = opt("replay"), QUIET = process.argv.includes("--quiet");
const TZ = "Europe/Berlin", DAY = 86_400_000_000, HOUR = DAY / 24;
const NOW = Date.UTC(2026, 10, 13, 10, 7) * 1000; // 2026-11-13, 11:07 in Berlin; the clocks went back on 2026-10-25, forward on 03-29
let s = SEED * 2654435761 >>> 0;
const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const int = (n) => Math.floor(rnd() * n), pick = (a) => a[int(a.length)], zipf = (a) => a[Math.floor(a.length * rnd() ** 3)], maybe = (p, v) => (rnd() < p ? v : undefined);

// ---- the stream
const UAS = ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0", "Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36", "SomethingOdd/1.0 (unknown)"];
const PATHS = ["/", "/posts/a/", "/posts/b/", "/about/", "/posts/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82/", "/posts/emoji-😀/", "/a?utm_source=x&id=5", "/docs/index.html", "/tags/rust%20lang", "/x/" + "long".repeat(60), "/q?ref=friend", "/Posts/A", ...Array.from({ length: 60 }, (_, i) => `/posts/${i}/`)];
const REFS = [null, null, null, "", "https://www.google.com/", "https://news.ycombinator.com/item?id=1", "https://t.co/abc", "https://duckduckgo.com/?q=x", "https://chatgpt.com/", "https://www.reddit.com/r/x/", "https://a.test/other/", "https://blog.example.org/a/b?c=d", "android-app://com.google.android.gm/",
  "not a url", "https://mail.google.com/", "https://lnkd.in/xyz", "https://perplexity.ai/search", "https://bing.com/search?q=1", "http://localhost:3000/", "https://b.test/x", "https://Пример.рф/страница"];
const UTM = ["utm_source=news&utm_medium=email&utm_campaign=nov", "utm_medium=cpc&utm_source=google&utm_term=analytics", "utm_source=twitter&utm_medium=social&utm_content=a%20b", "utm_medium=weird%2Bthing", "ref=producthunt", "source=foo", "gclid=1"];
const COUNTRIES = ["DE", "DE", "US", "US", "GE", "PT", "FR", "", "XX", "T1"], CITIES = { DE: ["Berlin", "München"], US: ["New York", ""], GE: ["Tbilisi", "Batumi"], FR: ["Saint-Étienne"] };
const TITLE = (p) => pick([`Title of ${p.slice(0, 40)}`, `  Spaced   ${p.slice(0, 12)} `, "", undefined]);
const NAMES = ["signup", "Newsletter: Join", "click <b>", "событие", "Outbound Link: Click", "File Download"];
const bot = [];
function event(site, ts, v, first) {
  const p = v.path = first || rnd() < 0.7 ? zipf(PATHS) : v.path, q = first && rnd() < 0.15 ? (p.includes("?") ? "&" : "?") + pick(UTM) : "";
  const b = { d: site, u: `https://${rnd() < 0.1 ? "www." : ""}${site}${p}${q}${maybe(0.05, "#top") ?? ""}`, r: first ? v.ref : `https://${site}/`, s: v.s };
  if (rnd() < 0.12) { b.n = zipf(NAMES); if (b.n.startsWith("Out")) b.p = { url: pick(["https://github.com/x", "https://example.com/?a=1", "mailto:x@y.z"]) }; else if (b.n.startsWith("File")) b.p = { url: `https://${site}/files/${int(5)}.pdf` }; else if (rnd() < 0.6) b.p = { plan: pick(["free", "pro"]), n: int(3), ok: rnd() < 0.5 }; } else b.t = TITLE(p);
  return { body: JSON.stringify(b), ua: v.ua, ip: v.ip, country: v.country, city: v.city, ts: Math.round(ts) };
}
function stream(site, n, from, to) {
  const out = [], people = Array.from({ length: 400 }, (_, i) => ({ ip: i % 7 ? `10.${i >> 8}.${i & 255}.${int(250)}` : `2001:db8::${i.toString(16)}`, ua: zipf(UAS), s: pick(["desktop", "mobile", "tablet", "laptop"]), country: pick(COUNTRIES) }));
  while (out.length < n) {
    const v = { ...pick(people), ref: pick(REFS) };
    v.city = pick(CITIES[v.country] ?? [""]);
    let t = rnd() < 0.25 ? to - rnd() * 3 * DAY : rnd() < 0.15 ? Date.UTC(2026, 9, 24, 21) * 1000 + rnd() * 30 * HOUR : from + rnd() ** 0.6 * (to - from);
    for (let i = 0, k = 1 + Math.floor(rnd() ** 3 * 9); i < k && t < to; i++) { out.push(event(site, t, v, i === 0)); t += rnd() < 0.08 ? (25 + rnd() * 12) * 60e6 : rnd() * 400e6; }
  }
  out.sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < out.length; i++) if (rnd() < 0.01) { const j = Math.min(out.length - 1, i + int(20)); [out[i], out[j]] = [out[j], out[i]]; } // some arrive late
  for (let i = 0; i < n / 500; i++) out.splice(int(out.length), 0, { ...pick(out), body: pick(["{", "[]", "null", '{"d":5}', JSON.stringify({ d: site }), JSON.stringify({ d: site, u: "ftp://x/", s: "desktop" }), JSON.stringify({ d: "c.test", u: "https://c.test/", s: "desktop" }), JSON.stringify({ d: site, u: `https://${site}/`, s: "desktop", n: "x".repeat(500) })]) });
  return out;
}

// ---- the two sides
let worker = null;
const HERE = join(dirname(fileURLToPath(import.meta.url)), "../../..");
async function startWorker(port, root) {
  const dir = mkdtempSync(join(tmpdir(), "humble-diff-")), log = openSync(join(dir, "log"), "w");
  const vars = { FLUSH_MS: 1, TEST_MODE: 1, SITES: "a.test,b.test", TZ, DASHBOARD_TOKEN: "test-token", PUBLIC_DASHBOARD: true };
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) throw new Error(`port ${port} is taken, perhaps by a run that was killed: its data would be compared`);
  const c = spawn(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--port", port, "--ip", "127.0.0.1", "--persist-to", join(dir, "state"), ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])].map(String), { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, detached: true, stdio: ["ignore", log, log] });
  const url = `http://127.0.0.1:${port}/_a`;
  for (let i = 0; i < 240; i++) { if (await fetch(url + "/api/health").then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 250)); }
  return { url, stop: () => { try { process.kill(-c.pid, "SIGTERM"); } catch {} setTimeout(() => rmSync(dir, { recursive: true, force: true }), 800); } };
}
const rec = REPLAY ? JSON.parse(gunzipSync(readFileSync(REPLAY))) : [];
const PORT = +opt("port", 8871);
const vps = process.argv.includes("--worker") ? await startWorker(PORT, HERE) : await start(PORT, { config: { tz: TZ, public: true } });
if (!REPLAY) worker = await startWorker(PORT + 1, opt("root", HERE));
const sides = [{ url: vps.url, keys: { owner: "test-token", bad: "nope" }, vis: new Map() }, { url: worker?.url ?? "http://127.0.0.1:8872/_a", keys: { owner: "test-token", bad: "nope" }, vis: new Map() }];

const H = ["content-type", "content-disposition", "x-events", "content-range", "accept-ranges", "cache-control", "allow", "location"];
async function send(side, q) {
  const key = q.key && side.keys[q.key];
  const path = q.path.replace(/\{(\w+)\}/g, (_, k) => side.keys[k] ?? "none");
  const r = await fetch(side.url + path, { method: q.method ?? "GET", redirect: "manual", headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...(q.headers ?? {}) }, body: q.body === undefined ? undefined : typeof q.body === "string" ? q.body : JSON.stringify(q.body) });
  let b = Buffer.from(await r.arrayBuffer());
  const h = Object.fromEntries(H.map((k) => [k, r.headers.get(k)?.replace("private, no-store", "no-store") ?? null])); // both forbid storing
  if (path.includes(".ndjson.gz") && r.status === 200) b = gunzipSync(b);
  if (path.includes(".parquet")) b = b.subarray(0, 0); // its bytes differ; parquet.mjs reads the files
  return { status: r.status, h, t: b.toString("utf8") };
}
/** what may differ, made equal */
function same(x, side, path) {
  let t = x.t.replaceAll(side.url, "BASE");
  if (x.h["content-range"]) x.h["content-range"] = x.h["content-range"].replace(/\/\d+$/, "/N"); // session ids have no fixed length
  if (/export|raw/.test(path) && x.status < 300) {
    // the visitor ids come from random salts: numbered by first appearance
    t = t.replace(/"(visitor|session)":"([^"]*)"/g, (_, k, v) => { const id = v.slice(0, 16), key = id + /[ab]\.test/.exec(path), n = side.vis.get(key) ?? (side.vis.set(key, side.vis.size), side.vis.size - 1); return `"${k}":"v${n}${k === "session" ? v.slice(id.length) : ""}"`; });
    if (t[0] === "{" && !t.startsWith('{"site"')) return { status: x.status, h: x.h, b: t };
  }
  let j;
  try { j = JSON.parse(t); } catch { return { status: x.status, h: x.h, b: t }; }
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const o = {};
    for (const k of Object.keys(v).sort()) {
      if (["stats", "wall_ms", "last_used", "born"].includes(k)) continue; // meters and facts of the Worker; last_used is written hourly there
      if (k === "etag") o[k] = "E";
      else if (["created_at", "updated_at", "created", "updated", "revoked"].includes(k) && v[k] && v[k] !== true) o[k] = "T";
      else if (k === "token" && /^hb_/.test(v[k])) o[k] = v[k].replace(/_[a-z0-9]{8}_\w+$/, "_ID_SECRET");
      else if (k === "id" && /^[a-z0-9]{8}$/.test(v[k])) o[k] = "ID";
      else if (k === "text" && typeof v[k] === "string" && v[k][0] === "{") { try { o[k] = walk(JSON.parse(v[k])); } catch { o[k] = v[k]; } }
      else if (k === "error" && /JSON/.test(v[k])) o[k] = "not JSON"; // the parser's own words
      else o[k] = walk(v[k]);
    }
    return o;
  };
  const b = walk(j), hint = (v) => JSON.stringify(v)
    // the hints name each product's own command, and where to look
    .replaceAll("node ~/humble/cli/humble.mjs ", "humble ").replaceAll("the installer registers it", "it prints the command that registers it").replaceAll("one Worker + one storage request", "one request").replace(/\((in \.humble\/keys\.json of the install|`humble setup` printed[^)]*)\)/, "(WHERE)");
  if (x.status >= 400) x.h["cache-control"] = null; // the VPS binary forbids storing every answer
  return { status: x.status, h: x.h, b: hint(b) };
}
let done = 0, at = 0;
const bad = [];
/** Requests that name no time are answered for today. The recorded answers have their own today, so they are asked for it */
const RECORDED = Date.UTC(2026, 11, 26, 16) * 1000;
function asRecorded(q) {
  if (q.path.startsWith("/api/v1/config") && !q.path.includes("now=")) return { ...q, path: `${q.path}${q.path.includes("?") ? "&" : "?"}now=${RECORDED}` };
  if (q.path === "/api/v1/overview" && q.body && typeof q.body === "object" && !Array.isArray(q.body) && !("now" in q.body)) return { ...q, body: { ...q.body, now: RECORDED } };
  return q;
}
async function both(q, keep) {
  if (REPLAY) q = asRecorded(q);
  const [a, b] = await Promise.all([send(sides[0], q), REPLAY ? rec[at] : send(sides[1], q)]);
  if (RECORD) rec.push(b);
  at++, done++;
  keep?.(sides[0], JSON.parse(a.t)), keep?.(sides[1], JSON.parse(b.t));
  if (REPLAY) b.t = b.t.replaceAll("https://example.com/a%20b", "https://example.com/a b"); // 0.7.0 rewrote a note's link, now it is stored as written
  const [x, y] = [same(a, sides[0], q.path), same(b, sides[1], q.path)];
  if (JSON.stringify(x) !== JSON.stringify(y)) bad.push({ q, vps: x, cf: y });
}
const post = (path, body, key) => both({ path, method: "POST", body, key });
const mcp = (name, args, key = "owner") => post("/api/mcp?now=" + NOW, { jsonrpc: "2.0", id: at, method: "tools/call", params: { name, arguments: args } }, key);

// ---- requests, made at random from the values the stream has
const DIMS = ["path", "host", "ref_host", "country", "city", "os", "os_version", "browser", "browser_version", "device", "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "entry_page", "exit_page", "event_name"];
const EXTRA = ["channel", "outbound", "download", "agent", "agent_page", "agent_event", "nope"];
const VAL = { path: ["/", "/posts/a", "/posts/a/", "/about", "/posts/3", "/nope"], host: ["a.test", "www.a.test"], ref_host: ["", "news.ycombinator.com", "google.com", "chatgpt.com"], country: ["DE", "US", ""], city: ["Berlin", "München", ""], os: ["Linux", "Windows", "iOS", ""], browser: ["Chrome", "Safari", ""], device: ["desktop", "mobile"],
  utm_medium: ["email", "cpc", ""], utm_source: ["news", "producthunt"], utm_campaign: ["nov"], event_name: ["signup", "Outbound Link: Click", "событие"], entry_page: ["/", "/posts/a"], exit_page: ["/", "/about"] };
const PER = ["today", "7d", "30d", "90d", "12mo", "all", "yesterday", "6mo", "mtd"];
const date = () => new Date((NOW - rnd() * 420 * DAY) / 1000).toISOString().slice(0, 10);
const range = () => { if (rnd() < 0.6) return { period: pick(PER) }; const r = pick([[date(), date()].sort(), ["2026-10-24", "2026-10-26"], ["2026-10-25", "2026-10-25"], ["2026-03-29", "2026-03-29"], ["2026-03-01", "2026-04-02"], ["2025-01-01", "2026-11-13"], ["2026-11-10", "2026-12-02"]]); return { from: r[0], to: r[1] }; };
const fdim = () => pick(Object.keys(VAL));
const filters = () => Array.from({ length: pick([0, 0, 1, 1, 2, 3]) }, fdim).map((dim) => ({ dim, value: pick(VAL[dim]) }));
const query = () => ({ site: pick(["a.test", "a.test", "a.test", "b.test"]), ...range(), filters: maybe(0.8, filters()), granularity: maybe(0.3, pick(["hour", "day", "week", "month"])), now: NOW });
const MD = [...DIMS, "ref_path", "props", "channel", "page", "source", "hour", "day", "week", "month", "hour_of_day", "weekday", "browsr", "Country"];
const qf = () => Array.from({ length: pick([0, 0, 1, 1, 2]) }, () => { const dim = pick([...Object.keys(VAL), "channel"]), v = dim === "channel" ? ["Search", "email", "Social", "ai", "Direct", "x"] : VAL[dim]; const op = pick([undefined, "eq", "neq", "in", "contains", "prefix", "!=", "like", "gt"]); return op === "in" ? { dim, op, values: [pick(v), pick(v)] } : { dim, op, value: pick(v) }; });
const REQ = [
  [30, () => post("/api/v1/overview", { ...query(), rt: maybe(0.3, true) }, maybe(0.7, "owner"))],
  [30, () => { const dim = pick([...DIMS, ...EXTRA]); return post("/api/v1/list", { ...query(), dim, limit: maybe(0.5, pick([1, 3, 50, 1000, 1001])), search: maybe(0.3, pick(["a", "POST", "é", "%", ""])), channel: dim === "channel" ? maybe(0.5, pick(["Search", "Direct", "Social", "Email", "Referral", "x"])) : maybe(0.03, "Search"), agent: dim.startsWith("agent") ? maybe(0.4, pick(["webdriver", "chatgpt", "x"])) : undefined }, "owner"); }],
  [14, () => mcp("query", { site: "a.test", ...range(), group_by: maybe(0.85, pick(MD)), metrics: maybe(0.7, Array.from({ length: 1 + int(4) }, () => pick(["visitors", "pageviews", "sessions", "bounce_rate", "avg_visit_s", "events", "visits", "nope"]))), filters: maybe(0.7, qf()), order_by: maybe(0.3, pick(["sessions", "bounce_rate", "events", "avg_visit_s"])), limit: maybe(0.3, pick([1, 5, 1000, 0])) })],
  [8, () => mcp("overview", { site: "a.test", ...range(), filters: maybe(0.4, Object.fromEntries(filters().map((f) => [f.dim, f.value]))) }, pick(["owner", "read"]))],
  [8, () => mcp("list", { site: pick(["a.test", "https://B.test/x"]), dim: pick([...DIMS, ...EXTRA, "pages", "links"]), ...range(), limit: maybe(0.4, pick([1, 20, 101])), search: maybe(0.2, "a"), channel: maybe(0.1, "search"), granularity: maybe(0.1, "day") }, "read")],
  [3, () => mcp("agents", { site: "a.test", ...range(), agent: maybe(0.3, pick(["webdriver", "chatgpt", "zzz"])), path: maybe(0.2, "/posts/a"), limit: maybe(0.3, 2) })],
  [3, () => mcp("export_day", { site: "a.test", date: pick([date(), "2026-10-25", "2026-03-29", "2026-11-13", undefined, "2027-01-01", "x"]), limit: maybe(0.5, pick([5, 1000])) })],
  [2, () => mcp("raw_export", { site: "a.test", ...range(), format: maybe(0.5, pick(["parquet", "ndjson", "ndjson.gz", "csv"])) }, pick(["owner", "raw", "read"]))],
  [4, () => both({ path: `/api/v1/export?site=a.test&day=${pick([date(), date(), "2026-10-25", "2026-03-29", "2026-11-13", "2026-1-1"])}&now=${NOW}`, key: "owner" })],
  [4, () => both({ path: `/api/v1/raw/${pick(["a.test", "b.test", "c.test"])}/${pick([date(), date(), "2026-10-25", "2026-11-13", "2026-11-14", "2026-13-41"])}.${pick(["ndjson", "ndjson.gz", "parquet"])}?now=${NOW}`, key: pick(["owner", "raw", "read", undefined]) })],
  [5, () => post("/api/query", { queries: Array.from({ length: 1 + int(3) }, () => { const from = NOW - rnd() * 90 * DAY; return { site: pick(["a.test", "b.test"]), from: Math.floor(from), to: Math.floor(from + rnd() * 20 * DAY), tz: maybe(0.5, pick([TZ, "America/New_York", "Mars/X"])), group_by: maybe(0.6, pick(["path", "country", "time:day", "time:hour", "props"])), order_by: maybe(0.3, "events"), limit: maybe(0.5, 7), filters: maybe(0.4, [{ dim: "country", op: pick(["eq", "neq", "in"]), values: ["DE"] }]) }; }), rt: maybe(0.2, { now: NOW }) }, "owner")],
  [2, () => both({ path: `/api/v1/${pick(["realtime", "config", "sites"])}?site=${pick(["a.test", "b.test", "c.test", ""])}&now=${NOW}` })],
];
const total = REQ.reduce((a, x) => a + x[0], 0);
const random = () => { let n = rnd() * total; for (const [w, f] of REQ) if ((n -= w) < 0) return f(); };

// killed half-way: the Worker, a process group of its own, must not stay behind
for (const e of ["SIGTERM", "SIGINT"]) process.on(e, () => { worker?.stop(); process.exit(1); });
// ---- the run
const t0 = Date.now(), says = (m) => QUIET || console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${m}`);
async function feed(items) {
  // alone: bulk answers only a count, and it must be the same
  for (let i = 0; i < items.length; i += 2500) await both({ path: "/api/test/bulk", method: "POST", key: "owner", body: items.slice(i, i + 2500) });
}
const a = stream("a.test", N, NOW - 430 * DAY, NOW - 6 * 60e6), b = stream("b.test", N / 20, NOW - 40 * DAY, NOW);
await both({ path: "/api/tokens", method: "POST", key: "owner", body: { name: "r" } }, (x, j) => (x.keys.read = j.token));
await both({ path: "/api/tokens", method: "POST", key: "owner", body: { name: " W ", scope: "annotate" } }, (x, j) => (x.keys.note = j.token));
await both({ path: "/api/tokens", method: "POST", key: "owner", body: { scope: "raw,annotate" } }, (x, j) => (x.keys.raw = j.token));
await post("/api/v1/overview", { site: "a.test", period: "30d", now: NOW }, "owner"); // an empty site
await mcp("overview", { site: "a.test" });
// the first part stays in the log (no compaction), the second is compacted as time goes by, the last forced
for (const x of ["a.test", "b.test"]) await both({ path: `/api/test/pause?on=1&site=${x}`, key: "owner" });
const cut = Math.floor(a.length * 0.1);
await feed(a.slice(0, cut));
says(`${cut} events in the log`);
for (let i = 0; i < R / 10; i++) await random();
for (const x of ["a.test", "b.test"]) await both({ path: `/api/test/pause?on=0&site=${x}`, key: "owner" });
await feed(a.slice(cut)), await feed(b);
says(`${a.length + b.length} events, ${bad.length} of ${done} answers differ`);

// single hits: bots, agents, clouds, malformed ones; each answer counts
for (let i = 0; i < 400; i++) {
  const v = { ip: `10.77.0.${int(40)}`, ua: rnd() < 0.5 ? zipf(UAS) : pick(["curl/8.5.0", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36", "", "python-requests/2.31", "Mozilla/5.0 (compatible; GPTBot/1.2)"]), s: maybe(0.8, "desktop"), ref: pick(REFS), country: pick(COUNTRIES), city: "" };
  const e = event(pick(["a.test", "a.test", "b.test", "c.test"]), NOW - (rnd() < 0.7 ? rnd() * 5 * HOUR : rnd() * 3 * DAY), v, true), j = JSON.parse(e.body);
  if (rnd() < 0.15) j.w = 1;
  const body = rnd() < 0.05 ? pick(["", "{", '"x"', "[1]", " ".repeat(17000)]) : JSON.stringify(j);
  await both({ path: "/api/event", method: "POST", body, headers: { "user-agent": v.ua, "x-test-time": String(e.ts), "x-test-ip": v.ip, "x-test-country": v.country, "x-test-city": "", "x-test-asn": pick(["0", "0", "0", "16509", "24940"]), ...(rnd() < 0.05 ? { "signature-agent": '"https://chatgpt.com"' } : {}) } });
}
// the Worker keeps its bot counts for a while; an accepted hit carries them to the object
if (!REPLAY) await new Promise((r) => setTimeout(r, 1500));
for (const x of ["a.test", "b.test"]) for (let i = 0; i < 2; i++) {
  await both({ path: "/api/event", method: "POST", body: { d: x, u: `https://${x}/last/`, s: "desktop" }, headers: { "user-agent": UAS[0], "x-test-time": String(NOW - 30e6 + i), "x-test-ip": "10.1.1.1", "x-test-country": "DE", "x-test-city": "" } });
  if (!REPLAY) await new Promise((r) => setTimeout(r, 300));
}
says("single hits sent");

// notes: written by each kind of key, wrong ones too
const NOTE = [{ date: "2026-11-01", text: "Released 1.0" }, { date: "2026-10-25", time: "02:30", text: "Posted <b>somewhere</b>", url: "https://example.com/a b" }, { date: "2026-11-01", text: "Released 1.0" }, { date: "2026-11-05", text: "Public one", visibility: "public" }, { date: "2026-11-05", text: "x", public: true }, { text: "today's" }, { date: "2026-02-30", text: "x" }, { date: "2026-11-02" }, { date: "2026-11-02", text: "" },
  { date: "2026-11-02", text: "y".repeat(3000) }, { date: "2026-11-02", text: "t", time: "25:00" }, { date: "2026-11-02", text: "t", url: "javascript:x" }, { date: "2026-11-02", text: "t", zzz: 1 }, [], { date: "2027-11-02", text: "later" }, { date: "2026-11-03", text: "line\nbreak \u0007 and 😀" }];
for (const n of NOTE) for (const k of ["owner", "note"]) await post("/api/v1/annotations?site=a.test&now=" + NOW, n, k);
for (const k of ["read", "bad", undefined]) await post("/api/v1/annotations?site=a.test", NOTE[0], k);
await both({ path: "/api/v1/annotations", method: "POST", body: "{", key: "owner" });
for (let id = 1; id <= 6; id++) for (const k of ["note", "owner"]) await both({ path: `/api/v1/annotations/${id}?site=a.test&now=${NOW}`, method: "PATCH", body: pick([{ text: "Changed " + id }, { visibility: "public" }, { visibility: "x" }, { date: "2026-11-04" }, { time: null }, { url: null }, {}, { text: 5 }]), key: k });
for (const id of [2, 2, 99, 0]) for (const k of ["note", "owner"]) await both({ path: `/api/v1/annotations/${id}?site=a.test`, method: "DELETE", key: k });
for (const k of ["owner", "read", undefined]) for (const r of ["", "&from=2026-10-01&to=2026-11-30", "&from=x", "&from=2026-11-30&to=2026-10-01"]) await both({ path: "/api/v1/annotations?site=a.test" + r, key: k });
for (const k of ["owner", "note", "read"]) {
  for (const a of [{ date: "2026-11-06", text: "by an agent" }, { date: "2026-11-06", text: "by an agent" }, { action: "update", id: 3, text: "new" }, { action: "delete", id: 3 }, { action: "zap" }, { id: 4, text: "z" }, {}]) await mcp("annotate", { site: "a.test", ...a }, k);
  await mcp("annotations", { site: "a.test", from: "2026-01-01", to: "2026-12-31" }, k), await mcp("annotations", { site: "a.test" }, k);
}
says("notes done");

// refusals, odd methods and paths, every kind of key
for (const key of ["owner", "read", "note", "raw", "bad", undefined]) {
  for (const p of ["/api/auth", "/api/tokens", "/api/v1/config", "/api/v1/sites", "/api/v1/realtime?site=a.test&now=" + NOW, "/api/v1/export?site=a.test&day=2026-11-12", "/api/v1/raw/a.test/2026-11-12.ndjson", "/api/v1/raw/a.test/2026-11-12.csv", "/api/v1/nope", "/api/v1/overview", "/api/v1/list", "/api/query", "/api/realtime?now=" + NOW, "/api/zzz", "/api/v1/annotations/5"]) await both({ path: p, key });
  for (const p of ["/api/v1/overview", "/api/v1/list", "/api/query"]) for (const body of ["", "{", "[]", "null", "5", {}, { site: "c.test" }, { site: 5 }, { site: "a.test", period: 5 }, { site: "a.test", filters: {} }, { queries: [] }, { queries: [5] }, { queries: [{ site: "a.test" }] }, { site: "a.test", dim: "path", limit: "5" }]) await post(p, body, key);
  for (const n of ["sites", "realtime", "nope", "overview"]) await mcp(n, n === "overview" ? 5 : {}, key);
}
for (const b of [[], [1], { jsonrpc: "1.0" }, { jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "ping" }, { jsonrpc: "2.0", id: "x", method: "zz" }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }]) await post("/api/mcp", b);
for (const k of ["{owner}", "{read}", "none"]) await both({ path: `/api/v1/export?site=a.test&day=2026-11-12&token=${k}` }), await both({ path: `/api/auth?key=${k}` });
await both({ path: "/api/tokens", key: "owner" });
for (const b of [{ scope: "admin" }, { scope: 5 }, { name: "x".repeat(200) }, "{"]) await post("/api/tokens", b, "owner");
for (const h of ["bytes=0-9", "bytes=5-", "bytes=99999999-", "bytes=-5", "x"]) await both({ path: `/api/v1/raw/a.test/2026-11-12.ndjson?now=${NOW}`, key: "owner", headers: { range: h } });
says("refusals done");

for (let i = 0; i < R / 2; i++) await random();
says("random requests over the compacting data done");
// here the finished days forget their visitors' ids (0.7.0 kept them), so the ids are numbered anew
for (const x of ["a.test", "b.test"]) await fetch(`${vps.url}/api/test/salts?site=${x}&now=${NOW + 2 * DAY}`, { method: "POST", headers: { authorization: "Bearer test-token" } });
sides.forEach((x) => x.vis.clear());
for (const x of ["a.test", "b.test"]) await both({ path: `/api/compact?site=${x}&force=1&steps=500&now=${NOW + 2 * DAY}`, method: "POST", key: "owner" }).then(() => { const b = bad.at(-1); if (b?.q.path.startsWith("/api/compact")) bad.pop(); }); // the shapes differ
for (let i = 0; i < R / 2; i++) await random();
says(`${done} answers compared, ${bad.length} differ`);

if (RECORD) writeFileSync(RECORD, gzipSync(JSON.stringify(rec), { level: 9 }));
worker?.stop();
if (vps.kill) { await vps.kill(); rmSync(vps.dir, { recursive: true, force: true }); } else vps.stop();
const where = (a, b) => { a = JSON.stringify(a), b = JSON.stringify(b); let i = 0; while (i < a.length && a[i] === b[i]) i++; return `\n    this: …${a.slice(Math.max(0, i - 80), i + 160)}\n    other: …${b.slice(Math.max(0, i - 80), i + 260)}`; };
const kinds = new Map();
for (const x of bad) { const k = x.q.path.split("?")[0] + " " + (x.q.body?.params?.name ?? ""); (kinds.get(k) ?? kinds.set(k, []).get(k)).push(x); }
for (const [k, v] of kinds) { console.log(`\n${k}: ${v.length} differ`); if (!QUIET) for (const x of v.slice(0, +opt("show", 3))) console.log("  " + (x.q.method ?? "GET") + " " + x.q.path.slice(0, 120) + " " + (x.q.key ?? "-") + " " + JSON.stringify(x.q.body ?? "").slice(0, 300) + where(x.vps, x.cf)); }
if (vps.out?.().split("\n").length > 3) console.log("\nserver log:", vps.out().slice(0, 1500));
console.log(bad.length ? `\nFAIL: ${bad.length} of ${done} answers differ` : `ok: ${done} answers equal`);
process.exit(bad.length ? 1 : 0);
