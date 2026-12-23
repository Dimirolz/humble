// The agent door, end to end against a test-mode Worker: MCP protocol, the five tools against
// the v1 API they wrap, structured errors, read tokens (create, role, scope, revoke), the site default by hostname.
//   node scripts/agent-test.mjs http://127.0.0.1:PORT/_a OWNER_TOKEN
// The Worker: wrangler dev -c wrangler.do.jsonc --var OBJECTS:do --var TEST_MODE:1 --var SITES:a.test,b.test
//   --var TZ:Asia/Tbilisi --var PUBLIC_DASHBOARD:false --var DASHBOARD_TOKEN:<owner> (fresh state).
// Prints one JSON line {ok, checks, failed: [...]}; exit 1 on any failure.
const [base, owner] = process.argv.slice(2);
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const DAY = 86_400_000_000;
const NOW = Date.UTC(2026, 10, 13, 10, 7) * 1000; // 2026-11-13 14:07 in Tbilisi (+04)
let checks = 0;
const failed = [];
const check = (name, ok, got) => { checks++; if (!ok) failed.push({ name, got: JSON.stringify(got)?.slice(0, 400) }); };
const req = async (path, { key, method = "GET", body, headers = {} } = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch {}
  return { status: r.status, j, t, h: r.headers };
};
let rpcId = 0;
const rpc = (method, params, key, qs = "") => req("/api/mcp" + qs, { key, method: "POST", body: { jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) } });
const call = async (name, args, key, now = NOW) => {
  const r = await rpc("tools/call", { name, arguments: args }, key, `?now=${now}`);
  const res = r.j?.result;
  return { r, isError: res?.isError, data: res ? JSON.parse(res.content[0].text) : null, structured: res?.structuredContent };
};

// ---- data: a.test over 10 local days (more in the last 7 than the 7 before), b.test one view
const events = [];
const paths = ["/", "/posts/a/", "/posts/b/", "/about/"];
for (let d = 0; d < 16; d++) {
  const n = d < 7 ? 6 + d : 3;
  for (let i = 0; i < n; i++) {
    const ts = NOW - d * DAY - (i * 7 + 1) * 60_000_000 - (d === 0 ? 0 : 3_600_000_000);
    events.push({ d: "a.test", ts, ip: `10.0.${d}.${i}`, path: paths[i % 4], ref: i % 3 === 0 ? "https://news.ycombinator.com/" : null, country: i % 2 ? "DE" : "PT" });
  }
}
events.push({ d: "b.test", ts: NOW - 120_000_000, ip: "10.9.9.9", path: "/b/", ref: null, country: "FR" });
// v0.5: titles, a newsletter campaign (utm_medium email), a city, outbound and download clicks
events.push({ d: "a.test", ts: NOW - 30 * 86_400_000_000, ip: "10.7.7.7", path: "/old/", ref: null, country: "DE" }); // only in 90d / all
events.push({ d: "a.test", ts: NOW - 2 * DAY, ip: "10.8.0.1", path: "/posts/a/?utm_source=buttondown&utm_medium=email&utm_campaign=nov", ref: null, country: "GE", city: "Tbilisi" });
events.push({ d: "a.test", ts: NOW - 2 * DAY + 60_000_000, ip: "10.8.0.1", path: "/posts/a/", n: "Outbound Link: Click", p: { url: "https://github.com/x" }, country: "GE", city: "Tbilisi" });
events.push({ d: "a.test", ts: NOW - 2 * DAY + 90_000_000, ip: "10.8.0.1", path: "/posts/a/", n: "File Download", p: { url: "https://a.test/files/guide.pdf" }, country: "GE", city: "Tbilisi" });
const TITLES = { "/": "Home", "/posts/a/": "Post A", "/posts/b/": "Post B", "/about/": "About me", "/b/": "B home", "/old/": "Old" };
for (const e of events) {
  const r = await req("/api/event", { method: "POST", headers: { "user-agent": UA, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country, ...(e.city ? { "x-test-city": e.city } : {}) },
    body: { d: e.d, u: `https://${e.d}${e.path}`, r: e.ref, s: "desktop", ...(e.n ? { n: e.n, p: e.p } : { t: TITLES[e.path.split("?")[0]] }) } });
  if (r.status !== 202 || !r.j?.ok) { check("ingest", false, r.t); break; }
}
// a bot (curl): dropped by the Worker, counted in `dropped` (it rides the next accepted event)
await req("/api/event", { method: "POST", headers: { "user-agent": "curl/8.5.0", "x-test-time": String(NOW - 60_000_000), "x-test-ip": "10.6.6.6" }, body: { d: "a.test", u: "https://a.test/", s: "desktop" } });
await req("/api/event", { method: "POST", headers: { "user-agent": UA, "x-test-time": String(NOW - 50_000_000), "x-test-ip": "10.0.0.0", "x-test-country": "PT" }, body: { d: "a.test", u: "https://a.test/", s: "desktop", t: "Home" } });
// v0.6: an AI agent (navigator.webdriver) reading a post: counted apart, never in the numbers above
await req("/api/event", { method: "POST", headers: { "user-agent": UA, "x-test-time": String(NOW - 45_000_000), "x-test-ip": "10.7.7.7" }, body: { d: "a.test", u: "https://a.test/posts/a", s: "desktop", w: 1 } });
await new Promise((r) => setTimeout(r, 300)); // group commit (FLUSH_MS)

// ---- protocol
let r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
check("initialize: echoes a supported version", r.j?.result?.protocolVersion === "2025-06-18", r.j);
check("initialize: tools capability", !!r.j?.result?.capabilities?.tools, r.j);
check("initialize: instructions say compare", /compare/i.test(r.j?.result?.instructions ?? ""), r.j);
r = await rpc("initialize", { protocolVersion: "1999-01-01" });
check("initialize: unknown version -> latest", r.j?.result?.protocolVersion === "2025-11-25", r.j);
r = await req("/api/mcp", { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } });
check("notification -> 202, no body", r.status === 202 && r.t === "", r);
r = await rpc("tools/list");
const names = r.j?.result?.tools?.map((t) => t.name) ?? [];
check("tools/list without a key", JSON.stringify(names) === JSON.stringify(["sites", "overview", "list", "agents", "realtime", "export_day", "query", "raw_export", "annotations", "annotate"]), names);
check("tools are read-only (but annotate)", r.j?.result?.tools?.every((t) => (t.name === "annotate") !== (t.annotations?.readOnlyHint === true)), r.j);
r = await rpc("nope/method");
check("unknown method -> -32601", r.j?.error?.code === -32601, r.j);
r = await req("/api/mcp", { method: "POST", body: "{not json" });
check("bad JSON -> -32700", r.j?.error?.code === -32700 && r.status === 400, r.j);
r = await req("/api/mcp");
check("GET -> 405", r.status === 405, r.status);
r = await req("/api/mcp", { method: "POST", body: [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }] });
check("batch: answers for requests only", Array.isArray(r.j) && r.j.length === 2 && r.j[0].id === 1 && r.j[1].id === 2, r.j);

// ---- auth and tokens
let c = await call("sites", {}, null);
check("tools/call without a key -> unauthorized tool error", c.isError && c.data?.code === "unauthorized" && !!c.data?.hint, c.data);
c = await call("sites", {}, "hb_ro_aaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
check("unknown read token -> unauthorized", c.isError && c.data?.code === "unauthorized", c.data);
r = await req("/api/tokens", { method: "POST", body: { name: "x" } });
check("token create without owner -> 401", r.status === 401 && r.j?.code === "unauthorized", r.j);
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "claude" } });
check("token create", r.status === 201 && /^hb_ro_[a-z0-9]{8}_/.test(r.j?.token ?? "") && r.j?.scope === "read", r.j);
const ro = r.j?.token, roId = r.j?.id;
r = await req("/api/tokens", { key: ro, method: "POST", body: {} });
check("a read token cannot make tokens", r.status === 401, r.status);
r = await req("/api/auth", { key: ro });
check("auth: read role", r.j?.role === "read", r.j);
r = await req("/api/auth", { key: owner });
check("auth: owner role", r.j?.role === "owner", r.j);
r = await req("/api/auth", { key: "wrong" });
check("auth: bad key -> 401", r.status === 401, r.status);
r = await req("/api/tokens", { key: owner });
check("token list has no secrets", r.j?.tokens?.length === 1 && !("hash" in r.j.tokens[0]) && !("token" in r.j.tokens[0]) && r.j.tokens[0].name === "claude", r.j);
r = await req("/api/v1/overview", { key: ro, method: "POST", body: { site: "a.test", period: "7d", now: NOW } });
check("read token opens the v1 dashboard API", r.status === 200 && r.j?.totals?.visitors > 0, r.status);
const v1 = r.j;
for (const p of ["/api/bundle?site=a.test&from=0&since=0&after=0", "/api/manifest?site=a.test", "/api/compact"]) {
  r = await req(p, { key: ro, method: p === "/api/compact" ? "POST" : "GET" });
  check(`read token does not open ${p.split("?")[0]}`, r.status === 401, r.status);
}
c = await call("sites", {}, ro, NOW);
check("sites", c.data?.sites?.map((s) => s.site).join() === "a.test,b.test" && c.data?.tz === "Asia/Tbilisi" && c.data?.today === "2026-11-13" && c.data?.default_site === null, c.data);
c = await call("sites", {}, null);
const viaQuery = await rpc("tools/call", { name: "sites", arguments: {} }, null, `?key=${ro}`);
check("?key= works for URL-only clients", viaQuery.j?.result?.isError === false, viaQuery.j);

// ---- tools vs the v1 API
c = await call("overview", { site: "a.test" }, ro);
const o = c.data;
check("overview ok", c.isError === false && o?.site === "a.test" && o?.tz === "Asia/Tbilisi", c.data);
check("overview: dates resolved", o?.period?.from === v1.range.from && o?.period?.to === v1.range.to && o?.compared_with?.from === v1.range.prevFrom && o?.compared_with?.to === v1.range.prevTo, o?.period);
check("overview: totals = v1", o?.totals?.visitors === v1.totals.visitors && o?.totals?.pageviews === v1.totals.pageviews && o?.totals?.sessions === v1.totals.sessions, [o?.totals, v1.totals]);
check("overview: previous = v1 prev", o?.previous?.visitors === v1.prev.visitors && o?.previous?.pageviews === v1.prev.pageviews, [o?.previous, v1.prev]);
const pct = v1.prev.visitors ? Math.round((1000 * (v1.totals.visitors - v1.prev.visitors)) / v1.prev.visitors) / 10 : null;
check("overview: change", o?.change?.visitors?.now === v1.totals.visitors && o?.change?.visitors?.before === v1.prev.visitors && o?.change?.visitors?.pct === pct, o?.change);
check("overview: bounce rate", o?.totals?.bounce_rate_pct === (v1.totals.sessions ? Math.round((1000 * v1.totals.bounces) / v1.totals.sessions) / 10 : null), [o?.totals, v1.totals]);
check("overview: series aligned", o?.series?.length === 7 && o.series.every((x, i) => x.date === v1.series[i].t.slice(0, 10) && x.visitors === v1.series[i].visitors && x.previous_visitors === v1.prevSeries[i].visitors), o?.series);
{ const tdo = (await call("overview", { site: "a.test", period: "today" }, ro)).data;
  check("overview today: hourly series up to now only", tdo?.series?.length === 15 && tdo.series[0].hour === "00:00" && tdo.series.at(-1).hour === "14:00", tdo?.series?.map((x) => x.hour)); }
check("overview: top 5 pages = v1 top", JSON.stringify(o?.top?.pages?.map((x) => x.path)) === JSON.stringify(v1.lists.path.rows.slice(0, 5).map((x) => x.key)), o?.top);
check("overview: small-numbers note", o?.notes?.some((n) => /small numbers/i.test(n)), o?.notes);
// v0.6: + ai_agents (~270 B here with one agent; two numbers when a period has none): 3,000 -> 3,300
check("overview answer is small", JSON.stringify(o).length < 3300, JSON.stringify(o).length);
c = await call("overview", { site: "a.test", period: "today" }, ro);
check("overview today: hourly, clipped compare", c.data?.series?.length === 15 && c.data?.series[0].hour === "00:00" && c.data?.compared_with?.clipped_to_same_time_of_day === true, c.data?.compared_with);
c = await call("overview", { site: "a.test", filters: { ref_host: "news.ycombinator.com" } }, ro);
const v1f = (await req("/api/v1/overview", { key: owner, method: "POST", body: { site: "a.test", period: "7d", now: NOW, filters: [{ dim: "ref_host", value: "news.ycombinator.com" }] } })).j;
check("overview: filters = v1 filtered", c.data?.totals?.visitors === v1f.totals.visitors && c.data?.filters?.ref_host === "news.ycombinator.com", [c.data?.totals, v1f.totals]);
c = await call("list", { site: "a.test", dim: "pages" }, ro);
check("list: alias pages -> path, = v1", c.data?.dim === "path" && c.data?.distinct_keys === v1.lists.path.total && c.data?.rows?.[0]?.path === v1.lists.path.rows[0].key && c.data.rows[0].rank === 1, c.data);
c = await call("list", { site: "a.test", dim: "country", limit: 1 }, ro);
check("list: limit", c.data?.rows?.length === 1 && c.data?.distinct_keys === 3, c.data); // PT, DE, GE
c = await call("list", { site: "a.test", dim: "path", search: "POSTS" }, ro);
check("list: search", c.data?.rows?.length === 2 && c.data.rows.every((x) => x.path.includes("/posts/")), c.data);
c = await call("list", { site: "a.test", dim: "ref_host" }, ro);
check("list: '' is (none)", c.data?.rows?.some((x) => x.key === "(none)"), c.data);
c = await call("realtime", { site: "b.test" }, ro);
// paths: v0.5 URL hygiene merges trailing slashes ("/b/" is stored as "/b")
check("realtime", c.data?.visitors === 1 && c.data?.pages?.[0]?.path === "/b" && c.data?.window_minutes === 5 && /^2026-11-13T14:07\+04:00$/.test(c.data?.as_of), c.data);
c = await call("export_day", { site: "a.test", date: "2026-11-13" }, ro);
const td = (await req("/api/v1/overview", { key: owner, method: "POST", body: { site: "a.test", period: "today", now: NOW } })).j;
check("export_day(today) totals = v1 today", c.data?.format === "humble-day/1" && c.data?.totals?.pageviews === td.totals.pageviews && c.data?.totals?.visitors === td.totals.visitors && c.data?.complete === false, [c.data?.totals, td.totals]);
check("export_day: 24 hours sum to pageviews", c.data?.hours?.length === 24 && c.data.hours.reduce((s, h) => s + h.pageviews, 0) === c.data.totals.pageviews, c.data?.hours);
check("export_day: local bounds", c.data?.from === "2026-11-13T00:00+04:00" && c.data?.to === "2026-11-14T00:00+04:00", [c.data?.from, c.data?.to]);
check("export_day: lists", c.data?.lists?.path?.length === c.data?.distinct_keys?.path && c.data?.lists?.country?.length === 2, c.data?.lists);
c = await call("export_day", { site: "a.test" }, ro);
const yd = 7 + 6 - 1; // day 1: n = 7 events
check("export_day default = yesterday, complete", c.data?.date === "2026-11-12" && c.data?.complete === true && c.data?.totals?.pageviews === 7, [c.data?.date, c.data?.totals, yd]);

// ---- v0.5: periods, custom ranges, channels, more lists, titles, dropped, link lists
const v1x = async (path, body, key = owner) => (await req(path, { key, method: "POST", body: { site: "a.test", now: NOW, filters: [], ...body } })).j;
for (const period of ["yesterday", "30d", "90d", "12mo", "all"]) {
  const x = (await call("overview", { site: "a.test", period }, ro)).data, y = await v1x("/api/v1/overview", { period });
  check(`overview ${period} = v1`, x?.period?.name === period && x?.period?.from === y.range.from && x?.period?.to === y.range.to && x?.period?.granularity === y.range.granularity && x?.totals?.visitors === y.totals.visitors && x?.series?.length === y.series.length, [x?.period, y?.range, x?.totals, y?.totals]);
}
{ const x = (await call("overview", { site: "a.test", period: "12mo" }, ro)).data;
  check("overview 12mo: month series keyed month", x?.series?.length === 12 && /^\d{4}-\d{2}$/.test(x.series[0].month ?? ""), x?.series?.slice(0, 2));
  const a = (await call("overview", { site: "a.test", period: "all" }, ro)).data;
  check("overview all: from the first day with data", a?.period?.from === "2026-10-14" && a?.totals?.pageviews > o.totals.pageviews, a?.period); }
{ const x = (await call("overview", { site: "a.test", from: "2026-11-01", to: "2026-11-13", granularity: "week" }, ro)).data;
  const y = await v1x("/api/v1/overview", { from: "2026-11-01", to: "2026-11-13", granularity: "week" });
  check("overview custom range + granularity = v1", x?.period?.name === "custom" && x?.period?.from === "2026-11-01" && x?.period?.granularity === "week" && x?.series?.[0]?.week === y.series[0].t.slice(0, 10) && x?.totals?.visitors === y.totals.visitors, [x?.period, x?.series?.[0]]); }
check("overview: top channels = v1 channel list", JSON.stringify(o?.top?.channels?.map((x) => [x.key, x.visitors])) === JSON.stringify(v1.lists.channel.rows.slice(0, 5).map((x) => [x.key, x.visitors])), [o?.top?.channels, v1.lists.channel?.rows]);
check("overview: pages carry titles", o?.top?.pages?.some((x) => x.title === "Post A"), o?.top?.pages);
check("overview: bots_dropped (ua)", o?.bots_dropped?.period?.ua >= 1 && o?.bots_dropped?.today?.ua >= 1, o?.bots_dropped);
check("overview: bots_dropped names a listed bot (ua/curl)", o?.bots_dropped?.today?.["ua/curl"] >= 1, o?.bots_dropped);
check("overview: ai_agents apart from the human numbers", o?.ai_agents?.page_views === 1 && o.ai_agents.top?.[0]?.agent === "webdriver" && o.ai_agents.top_pages?.[0]?.path === "/posts/a", o?.ai_agents);
{ const x = (await call("agents", { site: "a.test", period: "today", agent: "webdriver" }, ro)).data;
  check("agents tool: one agent's pages", x?.agents?.[0]?.page_views === 1 && x?.pages?.[0]?.path === "/posts/a", x);
  const y = await call("agents", { site: "a.test", period: "today", agent: "nobody" }, ro);
  check("agents tool: unknown agent -> unknown_agent with valid_values", y.isError === true && y.data?.code === "unknown_agent" && y.data?.valid_values?.includes("webdriver"), y.data); }
{ // the brief's question: "where did my visitors come from last 90 days, by channel" in one call, small
  const x = await call("list", { site: "a.test", dim: "channels", period: "90d" }, ro);
  const y = await v1x("/api/v1/list", { period: "90d", dim: "channel", limit: 10 });
  check("one call: channels for 90 days = v1", x.isError === false && x.data?.dim === "channel" && x.data?.period?.name === "90d" && JSON.stringify(x.data.rows.map((r) => [r.key, r.visitors])) === JSON.stringify(y.rows.map((r) => [r.key, r.visitors])), [x.data?.rows, y?.rows]);
  check("channels: Email from utm_medium, Social from HN", x.data?.rows?.some((r) => r.key === "Email") && x.data?.rows?.some((r) => r.key === "Social"), x.data?.rows);
  check("channels answer is small", JSON.stringify(x.data).length < 1500, JSON.stringify(x.data).length);
  const p = (await call("list", { site: "a.test", dim: "channel", channel: "social", period: "90d" }, ro)).data;
  check("channel parts: Social -> news.ycombinator.com via ref_host", p?.channel === "Social" && p?.rows?.[0]?.key === "news.ycombinator.com" && p.rows[0].via === "ref_host", p); }
for (const [dim, want] of [["utm_campaign", "nov"], ["utm_medium", "email"], ["city", "Tbilisi"], ["browser_version", null], ["os_version", null], ["host", "a.test"]]) {
  const x = (await call("list", { site: "a.test", dim, period: "30d" }, ro)).data, y = await v1x("/api/v1/list", { period: "30d", dim, limit: 10 });
  check(`list ${dim} = v1`, JSON.stringify(x?.rows?.map((r) => r.key === "(none)" ? "" : r.key)) === JSON.stringify(y.rows.map((r) => r.key)) && (!want || x.rows.some((r) => r.key === want)), [x?.rows, y?.rows]);
}
{ const x = (await call("list", { site: "a.test", dim: "outbound_links", period: "7d" }, ro)).data;
  check("list outbound: url + clicks", x?.dim === "outbound" && x?.rows?.[0]?.url === "https://github.com/x" && x.rows[0].clicks === 1, x);
  const d = (await call("list", { site: "a.test", dim: "downloads", period: "7d" }, ro)).data;
  check("list download", d?.rows?.[0]?.url === "https://a.test/files/guide.pdf", d);
  const t = (await call("list", { site: "a.test", dim: "path", period: "7d" }, ro)).data;
  check("list path: titles", t?.rows?.find((r) => r.path === "/posts/a")?.title === "Post A", t?.rows);
  const f = (await call("overview", { site: "a.test", period: "30d", filters: { city: "Tbilisi", utm_campaign: "nov" } }, ro)).data;
  check("filters on new dims (city, utm_campaign)", f?.totals?.pageviews === 1 && f?.filters?.city === "Tbilisi", f?.totals);
  const rt = (await call("realtime", { site: "a.test" }, ro)).data;
  check("realtime: titles", rt?.pages?.some((p) => p.title === "Home"), rt);
  const e = (await call("export_day", { site: "a.test", date: "2026-11-11" }, ro)).data;
  check("export_day: new lists (utm_campaign, city)", e?.lists?.utm_campaign?.some((r) => r.key === "nov") && e?.lists?.city?.some((r) => r.key === "Tbilisi"), e?.lists?.utm_campaign); }
r = await req("/api/v1/sites", { key: ro });
check("read token opens /api/v1/sites", r.status === 200 && r.j?.sites?.length === 2, r.j);
r = await req("/api/v1/export?day=2026-11-12&site=a.test", { key: ro });
check("read token does NOT open the raw export", r.status === 401, r.status);
r = await req(`/api/v1/export?day=2026-11-12&site=a.test&now=${NOW}`, { key: owner });
check("owner gets the raw export", r.status === 200 && r.t.trim().split("\n").length === 7, r.t.slice(0, 200));

// ---- errors
const err = async (name, args, code, valid) => {
  const x = await call(name, args, ro);
  check(`error ${name} ${JSON.stringify(args)} -> ${code}`, x.isError === true && x.data?.code === code && typeof x.data?.message === "string" && typeof x.data?.hint === "string" && (!valid || JSON.stringify(x.data?.valid_values) === JSON.stringify(valid)), x.data);
};
await err("overview", {}, "site_required", ["a.test", "b.test"]);
await err("overview", { site: "nope.test" }, "unknown_site", ["a.test", "b.test"]);
await err("overview", { site: "a.test", period: "week" }, "bad_argument", ["today", "yesterday", "7d", "30d", "90d", "12mo", "all"]);
await err("overview", { site: "a.test", from: "2026-11-01" }, "bad_argument");
await err("overview", { site: "a.test", from: "2026-11-10", to: "2026-11-01" }, "bad_argument");
await err("overview", { site: "a.test", period: "7d", from: "2026-11-01", to: "2026-11-10" }, "bad_argument");
await err("list", { site: "a.test", dim: "path", channel: "Social" }, "bad_argument");
await err("list", { site: "a.test", dim: "channel", channel: "Carrier pigeon" }, "bad_argument", ["Direct", "Search", "Social", "Email", "AI assistants", "Referral", "Paid"]);
await err("list", { site: "a.test", dim: "path", filters: { channel: "Search" } }, "bad_argument");
await err("list", { site: "a.test", dim: "colour" }, "bad_argument");
await err("list", { site: "a.test", dim: "path", limit: 0 }, "bad_argument");
await err("overview", { site: "a.test", filters: { path: 5 } }, "bad_argument");
await err("export_day", { site: "a.test", date: "2026-02-30" }, "bad_argument");
await err("export_day", { site: "a.test", date: "2026-11-20" }, "bad_argument");
r = await rpc("tools/call", { name: "drop_tables", arguments: {} }, ro);
check("unknown tool -> -32602 with valid_values", r.j?.error?.code === -32602 && r.j?.error?.data?.valid_values?.length === 10, r.j);
c = await call("overview", { site: "https://A.test/some/page" }, ro);
check("site given as a URL is normalized", c.isError === false && c.data?.site === "a.test", c.data);

// ---- dashboard default site by hostname, the install object is not a site
r = await req("/api/v1/config", { key: owner, headers: {} });
check("config default: first site", r.j?.site === "a.test", r.j);
r = await req("/api/v1/realtime?site=~install", { key: owner });
check("~install is not a site", r.status === 400, r.status);
r = await req("/api/realtime?site=a.test", { key: ro });
check("a read token does not open raw endpoints", r.status === 401, r.status);
r = await req("/api/v1/realtime?site=a.test", { key: ro });
check("a read token opens the dashboard API", r.status === 200, r.status);

// ---- v0.5 agentq: the query tool, raw-scope tokens, raw_export and the raw day files
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "duck", scope: "rw" } });
check("token scope typo -> 400 bad_scope with valid_values", r.status === 400 && r.j?.code === "bad_scope" && r.j?.valid_values?.join() === "read,annotate,raw,annotate,raw", r.j);
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "duck", scope: "raw" } });
const rawTok = r.j?.token, rawId = r.j?.id;
check("owner creates a raw token", r.j?.scope === "raw" && /^hb_ro_/.test(rawTok ?? ""), r.j);
r = await req("/api/tokens", { key: owner });
check("token list shows scopes", r.j?.tokens?.find((t) => t.id === rawId)?.scope === "raw" && r.j?.tokens?.find((t) => t.id === roId)?.scope === "read", r.j);
r = await req("/api/tokens", { key: rawTok, method: "POST", body: { name: "y" } });
check("a raw token cannot make tokens", r.status === 401, r.status);
c = await call("sites", {}, rawTok);
check("a raw token opens the MCP", c.isError === false && c.data?.sites?.length === 2, c.data);
// ---- v0.5 merge: scopes combine; annotate and raw each imply read, not each other
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "both", scope: "raw,annotate" } });
const bothTok = r.j?.token;
check("scope raw,annotate -> stored as annotate,raw, hb_an_", r.status === 201 && r.j?.scope === "annotate,raw" && /^hb_an_/.test(bothTok ?? ""), r.j);
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "arr", scope: ["read", "raw"] } });
check("scope as a list [read, raw] -> raw", r.status === 201 && r.j?.scope === "raw" && /^hb_ro_/.test(r.j?.token ?? ""), r.j);
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "an", scope: "annotate" } });
const anTok = r.j?.token;
check("scope annotate -> hb_an_", r.status === 201 && r.j?.scope === "annotate" && /^hb_an_/.test(anTok ?? ""), r.j);
r = await req("/api/tokens", { key: owner, method: "POST", body: { name: "x", scope: "annotate,admin" } });
check("scope with an unknown part -> 400 bad_scope", r.status === 400 && r.j?.code === "bad_scope", r.j);
r = await req("/api/auth", { key: bothTok });
check("auth role = the scope (annotate,raw)", r.j?.role === "annotate,raw", r.j);
c = await call("raw_export", { site: "a.test", period: "7d" }, anTok);
check("annotate token: raw_export -> forbidden_scope", c.isError === true && c.data?.code === "forbidden_scope", c.data);
c = await call("raw_export", { site: "a.test", period: "7d" }, bothTok);
check("annotate,raw token: raw_export ok", c.isError === false && c.data?.urls?.length === 7, c.data);
c = await call("annotations", { site: "a.test" }, rawTok);
check("raw token reads annotations", c.isError === false && Array.isArray(c.data?.annotations), c.data);
c = await call("annotate", { site: "a.test", date: "2026-11-10", text: "scope probe (raw)" }, rawTok);
check("raw token: annotate -> read_only", c.isError === true && c.data?.code === "read_only", c.data);
c = await call("annotate", { site: "a.test", date: "2026-11-10", text: "scope probe (both)" }, bothTok);
check("annotate,raw token: annotate ok, private", c.isError === false && c.data?.annotation?.visibility === "private", c.data);
const pid = c.data?.annotation?.id;
if (pid) await call("annotate", { site: "a.test", action: "delete", id: pid }, bothTok);
for (const [k, n] of [[anTok, "annotate"], [bothTok, "annotate,raw"]]) {
  r = await req("/api/v1/realtime?site=a.test", { key: k });
  check(`${n} token opens the dashboard API`, r.status === 200, r.status);
  r = await req("/api/realtime?site=a.test", { key: k });
  check(`${n} token does not open raw endpoints`, r.status === 401, r.status);
}
r = await req("/api/v1/raw/a.test/2026-11-11.ndjson?now=" + NOW, { key: anTok });
check("annotate token: raw file -> 401", r.status === 401, r.status);
r = await req("/api/v1/raw/a.test/2026-11-11.ndjson?now=" + NOW, { key: bothTok });
check("annotate,raw token: raw file 200", r.status === 200, r.status);
// query vs list/overview
const q7 = await call("query", { site: "a.test", group_by: "path", period: "7d", limit: 1000 }, ro);
const l7 = await call("list", { site: "a.test", dim: "path", period: "7d", limit: 100 }, ro);
const o7 = await call("overview", { site: "a.test", period: "7d" }, ro);
check("query: totals = overview", q7.isError === false && q7.data?.totals?.visitors === o7.data?.totals?.visitors && q7.data?.totals?.pageviews === o7.data?.totals?.pageviews, [q7.data?.totals, o7.data?.totals]);
check("query: path rows = list rows", q7.data?.rows?.length === l7.data?.rows?.length && q7.data.rows.every((x) => l7.data.rows.find((y) => y.path === x.path)?.visitors === x.visitors), [q7.data?.rows, l7.data?.rows]);
const qd = await call("query", { site: "a.test", group_by: "day", period: "7d", metrics: ["pageviews"] }, ro);
const qw = await call("query", { site: "a.test", group_by: "weekday", period: "7d", metrics: ["pageviews"] }, ro);
check("query: 7 day buckets, zeros filled", qd.data?.rows?.length === 7 && qd.data.rows.reduce((s, x) => s + x.pageviews, 0) === q7.data?.totals?.pageviews, qd.data?.rows);
check("query: weekday buckets sum to the total", qw.data?.rows?.length === 7 && qw.data.rows.reduce((s, x) => s + x.pageviews, 0) === q7.data?.totals?.pageviews, qw.data?.rows);
const qf = await call("query", { site: "a.test", group_by: "country", period: "7d", filters: [{ dim: "path", op: "prefix", value: "/posts/" }] }, ro);
const lf = await call("list", { site: "a.test", dim: "country", period: "7d", search: "" , filters: {} }, ro);
check("query: prefix filter narrows", qf.isError === false && qf.data.totals.pageviews < q7.data.totals.pageviews && qf.data.totals.pageviews === q7.data.rows.filter((x) => x.path.startsWith("/posts/")).reduce((s, x) => s + x.pageviews, 0), [qf.data?.totals, lf.data?.totals]);
const qe = await call("query", { site: "a.test", group_by: "entry_page", period: "7d", metrics: ["sessions", "bounce_rate"] }, ro);
check("query: entry_page sessions sum to total sessions", qe.data?.rows?.reduce((s, x) => s + x.sessions, 0) === qe.data?.totals?.sessions, qe.data);
const qc = await call("query", { site: "a.test", group_by: "channel", period: "7d", metrics: ["visitors"] }, ro);
const lc = await call("list", { site: "a.test", dim: "channel", period: "7d" }, ro);
check("query: channel rows = list channel rows", qc.data?.rows?.length === lc.data?.rows?.length && qc.data.rows.every((x) => lc.data.rows.find((y) => y.key === x.channel)?.visitors === x.visitors), [qc.data?.rows, lc.data?.rows]);
const qs = await call("query", { site: "a.test", group_by: "path", period: "7d", filters: [{ dim: "channel", value: "Social" }] }, ro);
check("query: channel filter = ref_host filter here", qs.isError === false && qs.data?.totals?.pageviews > 0 && qs.data?.totals?.pageviews === (await call("query", { site: "a.test", group_by: "path", period: "7d", filters: [{ dim: "ref_host", value: "news.ycombinator.com" }] }, ro)).data?.totals?.pageviews, qs.data);
const qerr = async (args, code, name, test = () => true) => { const x = await call("query", { site: "a.test", ...args }, ro); check(name, x.isError === true && x.data?.code === code && test(x.data), x.data); };
await qerr({ group_by: "pathh" }, "bad_argument", "query: typo -> hint with valid_values", (d) => d.valid_values?.includes("path") && /path/.test(d.hint ?? ""));
await qerr({ group_by: "path", metrics: ["revenue"] }, "bad_argument", "query: unknown metric -> valid_values", (d) => d.valid_values?.includes("bounce_rate"));
await qerr({ group_by: "path", filters: [{ dim: "path", op: "regex", value: "x" }] }, "bad_argument", "query: unknown op -> valid_values", (d) => d.valid_values?.includes("prefix"));
await qerr({ group_by: "path", filters: [{ dim: "channel", value: "Direct" }] }, "bad_argument", "query: Direct filter refused with a hint", (d) => /remainder/.test(d.hint ?? ""));
await qerr({ group_by: "hour", period: "90d" }, "bad_argument", "query: hourly over 31 days refused");
// raw_export and the files
c = await call("raw_export", { site: "a.test", period: "7d" }, ro);
check("raw_export with a read token -> forbidden_scope + hint", c.isError === true && c.data?.code === "forbidden_scope" && /--scope raw/.test(c.data?.hint ?? ""), c.data);
c = await call("raw_export", { site: "a.test", period: "7d" }, rawTok);
check("raw_export with a raw token: 7 urls + duckdb recipe", c.isError === false && c.data?.urls?.length === 7 && /EXTRA_HTTP_HEADERS/.test(c.data?.duckdb ?? "") && /read_parquet/.test(c.data?.duckdb ?? "") && !c.data.duckdb.includes(rawTok), c.data);
c = await call("raw_export", { site: "a.test", period: "30d" }, rawTok);
check("raw_export 30d: first/last url, no list", c.isError === false && !c.data?.urls && /2026-10-15\.parquet$/.test(c.data?.first_url ?? "") && /2026-11-13\.parquet$/.test(c.data?.last_url ?? ""), c.data);
const RAWD = "/api/v1/raw/a.test/2026-11-11";
const ex = await call("export_day", { site: "a.test", date: "2026-11-11" }, ro);
r = await req(RAWD + ".ndjson?now=" + NOW, { key: ro });
check("raw file with a read token -> 401", r.status === 401, r.status);
r = await req(RAWD + ".ndjson?now=" + NOW);
check("raw file without a key -> 401", r.status === 401, r.status);
r = await req(RAWD + ".ndjson?now=" + NOW, { key: rawTok });
const rows = r.status === 200 ? r.t.trim().split("\n").map((l) => JSON.parse(l)) : [];
check("raw ndjson: pageviews = export_day pageviews", rows.filter((x) => x.type === "pageview").length === ex.data?.totals?.pageviews && rows.length > 0, [r.status, rows.length, ex.data?.totals]);
check("raw ndjson: sessions, channel, local time", rows.every((x) => x.session && x.visitor && /Z$/.test(x.time) && !/Z$/.test(x.local_time)) && rows.some((x) => x.channel === "Email") && rows.some((x) => x.type === "event" && x.event_name === "Outbound Link: Click"), rows.slice(0, 3));
check("raw ndjson: visits = export_day sessions", new Set(rows.map((x) => x.session)).size === ex.data?.totals?.sessions, [new Set(rows.map((x) => x.session)).size, ex.data?.totals]);
r = await req(RAWD + ".ndjson?now=" + NOW, { key: owner });
check("owner opens the raw file too", r.status === 200, r.status);
const gz = await fetch(base + RAWD + ".ndjson.gz?now=" + NOW, { headers: { authorization: "Bearer " + rawTok } });
const gzt = gz.status === 200 ? await new Response((await gz.blob()).stream().pipeThrough(new DecompressionStream("gzip"))).text() : "";
check("raw ndjson.gz = ndjson", gzt.trim().split("\n").length === rows.length, [gz.status, gzt.length]);
const pq = await fetch(base + RAWD + ".parquet?now=" + NOW, { headers: { authorization: "Bearer " + rawTok } });
const pb = new Uint8Array(await pq.arrayBuffer());
const magic = (a, i) => String.fromCharCode(...a.slice(i, i + 4));
check("raw parquet: PAR1 at both ends", pq.status === 200 && magic(pb, 0) === "PAR1" && magic(pb, pb.length - 4) === "PAR1" && /parquet/.test(pq.headers.get("content-type") ?? ""), [pq.status, pb.length]);
r = await req(RAWD + ".parquet?now=" + NOW, { key: rawTok, method: "HEAD" });
check("raw HEAD: content-length = GET size", r.status === 200 && Number(r.h.get("content-length")) === pb.length, [r.status, r.h.get("content-length"), pb.length]);
const rg = await fetch(base + RAWD + ".parquet?now=" + NOW, { headers: { authorization: "Bearer " + rawTok, range: "bytes=0-3" } });
check("raw Range: 206 with the first bytes", rg.status === 206 && magic(new Uint8Array(await rg.arrayBuffer()), 0) === "PAR1", rg.status);
const rg2 = await fetch(base + RAWD + ".parquet?now=" + NOW, { headers: { authorization: "Bearer " + rawTok, range: `bytes=${pb.length + 10}-` } });
check("raw Range past the end: 416", rg2.status === 416, rg2.status);
r = await req("/api/v1/raw/a.test/2026-11-20.parquet?now=" + NOW, { key: rawTok });
check("raw future day -> 400", r.status === 400 && r.j?.error === "future_day", r.j);
r = await req("/api/v1/raw/a.test/2026-02-30.parquet?now=" + NOW, { key: rawTok });
check("raw bad day -> 400", r.status === 400 && r.j?.error === "bad_day", r.j);
r = await req("/api/v1/raw/nope.test/2026-11-11.parquet?now=" + NOW, { key: rawTok });
check("raw unknown site -> 400", r.status === 400, r.status);
r = await req("/api/v1/raw/a.test/2026-11-11.csv?now=" + NOW, { key: rawTok });
check("raw unknown format -> not served", r.status === 401 || r.status === 404, r.status);
r = await req("/api/realtime?site=a.test", { key: rawTok });
check("a raw token does not open the old raw endpoints", r.status === 401, r.status);
r = await req(`/api/tokens/${rawId}`, { key: owner, method: "DELETE" });
r = await req(RAWD + ".ndjson?now=" + NOW, { key: rawTok });
check("revoked raw token -> 401", r.status === 401, r.status);

// ---- revoke
r = await req(`/api/tokens/${roId}`, { key: owner, method: "DELETE" });
check("revoke", r.status === 200 && r.j?.revoked === true, r.j);
c = await call("sites", {}, ro);
check("revoked token stops at once in this isolate", c.isError && c.data?.code === "unauthorized", c.data);
r = await req("/api/v1/overview", { key: ro, method: "POST", body: { site: "a.test" } });
check("revoked token: dashboard API 401", r.status === 401, r.status);
r = await req(`/api/tokens/${roId}`, { key: owner, method: "DELETE" });
check("revoke twice -> 404 structured", r.status === 404 && r.j?.code === "not_found", r.j);
r = await req("/api/tokens", { key: owner });
check("list shows revoked", !!r.j?.tokens?.[0]?.revoked, r.j);

console.log(JSON.stringify({ ok: failed.length === 0, checks, failed }));
process.exit(failed.length ? 1 : 0);
