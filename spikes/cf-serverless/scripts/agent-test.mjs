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
for (const e of events) {
  const r = await req("/api/event", { method: "POST", headers: { "user-agent": UA, "x-test-time": String(e.ts), "x-test-ip": e.ip, "x-test-country": e.country },
    body: { d: e.d, u: `https://${e.d}${e.path}`, r: e.ref } });
  if (r.status !== 202 || !r.j?.ok) { check("ingest", false, r.t); break; }
}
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
check("tools/list without a key", JSON.stringify(names) === JSON.stringify(["sites", "overview", "list", "realtime", "export_day"]), names);
check("tools are read-only", r.j?.result?.tools?.every((t) => t.annotations?.readOnlyHint === true), r.j);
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
check("overview answer is small", JSON.stringify(o).length < 3000, JSON.stringify(o).length);
c = await call("overview", { site: "a.test", period: "today" }, ro);
check("overview today: hourly, clipped compare", c.data?.series?.length === 15 && c.data?.series[0].hour === "00:00" && c.data?.compared_with?.clipped_to_same_time_of_day === true, c.data?.compared_with);
c = await call("overview", { site: "a.test", filters: { ref_host: "news.ycombinator.com" } }, ro);
const v1f = (await req("/api/v1/overview", { key: owner, method: "POST", body: { site: "a.test", period: "7d", now: NOW, filters: [{ dim: "ref_host", value: "news.ycombinator.com" }] } })).j;
check("overview: filters = v1 filtered", c.data?.totals?.visitors === v1f.totals.visitors && c.data?.filters?.ref_host === "news.ycombinator.com", [c.data?.totals, v1f.totals]);
c = await call("list", { site: "a.test", dim: "pages" }, ro);
check("list: alias pages -> path, = v1", c.data?.dim === "path" && c.data?.distinct_keys === v1.lists.path.total && c.data?.rows?.[0]?.path === v1.lists.path.rows[0].key && c.data.rows[0].rank === 1, c.data);
c = await call("list", { site: "a.test", dim: "country", limit: 1 }, ro);
check("list: limit", c.data?.rows?.length === 1 && c.data?.distinct_keys === 2, c.data);
c = await call("list", { site: "a.test", dim: "path", search: "POSTS" }, ro);
check("list: search", c.data?.rows?.length === 2 && c.data.rows.every((x) => x.path.includes("/posts/")), c.data);
c = await call("list", { site: "a.test", dim: "ref_host" }, ro);
check("list: '' is (none)", c.data?.rows?.some((x) => x.key === "(none)"), c.data);
c = await call("realtime", { site: "b.test" }, ro);
check("realtime", c.data?.visitors === 1 && c.data?.pages?.[0]?.path === "/b/" && c.data?.window_minutes === 5 && /^2026-11-13T14:07\+04:00$/.test(c.data?.as_of), c.data);
c = await call("export_day", { site: "a.test", date: "2026-11-13" }, ro);
const td = (await req("/api/v1/overview", { key: owner, method: "POST", body: { site: "a.test", period: "today", now: NOW } })).j;
check("export_day(today) totals = v1 today", c.data?.format === "humble-day/1" && c.data?.totals?.pageviews === td.totals.pageviews && c.data?.totals?.visitors === td.totals.visitors && c.data?.complete === false, [c.data?.totals, td.totals]);
check("export_day: 24 hours sum to pageviews", c.data?.hours?.length === 24 && c.data.hours.reduce((s, h) => s + h.pageviews, 0) === c.data.totals.pageviews, c.data?.hours);
check("export_day: local bounds", c.data?.from === "2026-11-13T00:00+04:00" && c.data?.to === "2026-11-14T00:00+04:00", [c.data?.from, c.data?.to]);
check("export_day: lists", c.data?.lists?.path?.length === c.data?.distinct_keys?.path && c.data?.lists?.country?.length === 2, c.data?.lists);
c = await call("export_day", { site: "a.test" }, ro);
const yd = 7 + 6 - 1; // day 1: n = 7 events
check("export_day default = yesterday, complete", c.data?.date === "2026-11-12" && c.data?.complete === true && c.data?.totals?.pageviews === 7, [c.data?.date, c.data?.totals, yd]);

// ---- errors
const err = async (name, args, code, valid) => {
  const x = await call(name, args, ro);
  check(`error ${name} ${JSON.stringify(args)} -> ${code}`, x.isError === true && x.data?.code === code && typeof x.data?.message === "string" && typeof x.data?.hint === "string" && (!valid || JSON.stringify(x.data?.valid_values) === JSON.stringify(valid)), x.data);
};
await err("overview", {}, "site_required", ["a.test", "b.test"]);
await err("overview", { site: "nope.test" }, "unknown_site", ["a.test", "b.test"]);
await err("overview", { site: "a.test", period: "week" }, "bad_argument", ["today", "7d", "30d"]);
await err("list", { site: "a.test", dim: "colour" }, "bad_argument");
await err("list", { site: "a.test", dim: "path", limit: 0 }, "bad_argument");
await err("overview", { site: "a.test", filters: { path: 5 } }, "bad_argument");
await err("export_day", { site: "a.test", date: "2026-02-30" }, "bad_argument");
await err("export_day", { site: "a.test", date: "2026-11-20" }, "bad_argument");
r = await rpc("tools/call", { name: "drop_tables", arguments: {} }, ro);
check("unknown tool -> -32602 with valid_values", r.j?.error?.code === -32602 && r.j?.error?.data?.valid_values?.length === 5, r.j);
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
