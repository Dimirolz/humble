//! The MCP server for agents: src/core/mcp.ts. POST only, JSON answers, no sessions. The texts of `initialize` and
//! `tools/list` come from there (gen.mjs).
use crate::agentq;
use crate::api::{self, Ctx};
use hbrules::channels::CHANNELS;
use crate::core::{bad_arg, fail, Fail, Res, E};
use crate::http::Resp;
use crate::js::{len16, round, round1, strs, trim, J};
use crate::keys::{can, Who};
use crate::notes::{self, Writer};
use crate::serve::{serve, Ask};
use crate::site::{Site, View};
use crate::time::{add_days, is_day, local_date, local_iso, local_midnight};
use crate::v1::{self, is_link, Filter, Q, PERIODS};
use crate::obj;
use std::sync::OnceLock;

const PROTOCOLS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ALIAS: &[(&str, &str)] = &[("page", "path"), ("pages", "path"), ("referrer", "ref_host"), ("referrers", "ref_host"), ("source", "ref_host"), ("sources", "ref_host"), ("utm", "utm_source"), ("campaign", "utm_campaign"),
    ("campaigns", "utm_campaign"), ("medium", "utm_medium"), ("term", "utm_term"), ("content", "utm_content"), ("countries", "country"), ("cities", "city"), ("browsers", "browser"), ("devices", "device"), ("event", "event_name"),
    ("events", "event_name"), ("entry", "entry_page"), ("exit", "exit_page"), ("channels", "channel"), ("hosts", "host"), ("hostname", "host"), ("browser_versions", "browser_version"), ("os_versions", "os_version"),
    ("outbound_links", "outbound"), ("outbound_link", "outbound"), ("links", "outbound"), ("downloads", "download"), ("files", "download")];
const NEAR: &[(&str, &str)] = &[("week", "7d"), ("7 days", "7d"), ("last_7_days", "7d"), ("last_week", "7d"), ("month", "30d"), ("30 days", "30d"), ("last_30_days", "30d"), ("last_month", "30d"), ("day", "today"), ("90 days", "90d"),
    ("last_90_days", "90d"), ("quarter", "90d"), ("3 months", "90d"), ("year", "12mo"), ("12 months", "12mo"), ("last_year", "12mo"), ("last_12_months", "12mo"), ("1y", "12mo"), ("365d", "12mo"), ("all_time", "all"), ("all time", "all"),
    ("ever", "all"), ("24h", "today")];
const CH_NOTE: &str = "Channels count a reader once per channel a day, so channels can add up to more than the visitors; Direct = visitors minus the other channels.";
/// below this many visitors a change is noise
const SMALL: i64 = 50;

/// the texts of src/core/mcp.ts: {initialize, list}, with a mark where the command of the target goes
fn texts() -> &'static J {
    static T: OnceLock<J> = OnceLock::new();
    T.get_or_init(|| J::parse(include_bytes!("../data/mcp.json")).expect("mcp.json"))
}
fn text(c: &Ctx, k: &str) -> J {
    let t = texts().get(k).map_or(String::new(), J::to_string).replace("{token}", c.env.words.token);
    J::parse(t.as_bytes()).unwrap_or(J::Null)
}
fn tool_names() -> Vec<&'static str> {
    texts().get("list").map_or(vec![], |l| l.list("tools").iter().map(|t| t.s("name")).collect())
}

fn rpc_error(id: J, code: i64, message: &str, data: Option<J>) -> J {
    obj! {"jsonrpc": "2.0", "id": id, "error": obj! {"code": code, "message": message}.with_opt("data", data)}
}
fn result(id: J, r: J) -> J {
    obj! {"jsonrpc": "2.0", "id": id, "result": r}
}

pub async fn handle(c: &Ctx<'_>) -> Resp {
    if c.req.method != "POST" {
        return api::json(405, &obj! {"code": "method_not_allowed", "message": "MCP here is POST only (streamable HTTP, JSON answers, no SSE stream).", "hint": "POST a JSON-RPC message."}).with("allow", "POST, OPTIONS");
    }
    if c.req.body.len() > 65_536 && len16(&String::from_utf8_lossy(&c.req.body)) > 65_536 {
        return api::json(413, &rpc_error(J::Null, -32600, "message too large", None));
    }
    let Ok(b) = c.req.json() else { return api::json(400, &rpc_error(J::Null, -32700, "parse error: the body is not JSON", None)) };
    let one = [b];
    let batch = one[0].arr();
    let mut out: Vec<J> = Vec::new();
    for m in batch.unwrap_or(&one) {
        out.extend(message(c, m).await);
    }
    if out.is_empty() {
        return Resp::new(202, vec![]); // notifications and responses only
    }
    api::json(200, &if batch.is_some() { J::Arr(out) } else { out.remove(0) })
}

async fn message(c: &Ctx<'_>, m: &J) -> Option<J> {
    if m.s("jsonrpc") != "2.0" {
        return Some(rpc_error(J::Null, -32600, "invalid request: a JSON-RPC 2.0 object", None));
    }
    let method = m.get("method").and_then(J::str)?; // else a response from the client
    let id = m.get("id").filter(|_| !method.starts_with("notifications/"))?.clone();
    let p = m.get("params").cloned().unwrap_or(J::Null);
    Some(match method {
        "initialize" => {
            let v = PROTOCOLS.iter().find(|x| **x == p.s("protocolVersion")).unwrap_or(&PROTOCOLS[0]);
            result(id, text(c, "initialize").with("protocolVersion", *v))
        }
        "ping" => result(id, obj! {}),
        "tools/list" => result(id, text(c, "list")),
        "tools/call" => {
            let names = tool_names();
            let Some(name) = p.get("name").and_then(J::str) else { return Some(rpc_error(id, -32602, "params.name: the tool name", Some(obj! {"valid_values": strs(&names)}))) };
            if !names.contains(&name) {
                return Some(rpc_error(id, -32602, &format!("unknown tool {name}"), Some(obj! {"code": "unknown_tool", "valid_values": strs(&names)})));
            }
            let args = p.has("arguments").cloned().unwrap_or(obj! {});
            let (data, bad) = match call(c, name, &args).await {
                Ok(j) => (j, false),
                Err(E::Fail(f)) => (f.json(), true),
                Err(e) => {
                    (c.env.log)(&format!("mcp {name}: {e}"));
                    let f = Fail { status: 500, code: "internal", message: e.to_string().chars().take(300).collect(), hint: format!("Retry once; if it persists, check {}.", c.env.words.log), valid: None };
                    (f.json(), true)
                }
            };
            let content = vec![obj! {"type": "text", "text": data.to_string()}];
            result(id, obj! {"content": content, "structuredContent": if bad { obj! {"error": data} } else { data }, "isError": bad})
        }
        _ => rpc_error(id, -32601, &format!("method {method} not found"), Some(obj! {"valid_values": strs(&["initialize", "ping", "tools/list", "tools/call"])})),
    })
}

/// `undefined` for an argument that is not there, as the original prints it
pub fn show(v: Option<&J>) -> String {
    v.map_or("undefined".into(), J::to_string)
}

async fn call(c: &Ctx<'_>, name: &str, a: &J) -> Res<J> {
    let Some(who) = c.who().await? else {
        return fail(401, "unauthorized", "This MCP endpoint needs a read token.", format!("Send Authorization: Bearer <read token> (or ?key=<read token>). Create one with `{} create`; it prints the command that registers it with Claude Code.", c.env.words.token));
    };
    if !a.is_obj() {
        return bad_arg("arguments must be an object.", "Example: {\"period\": \"7d\"}.", &[]);
    }
    let cfg = c.env.cfg;
    let (tz, now) = (&cfg.tz[..], c.now);
    if name == "sites" {
        let l: Vec<J> = cfg.sites.iter().map(|s| obj! {"site": s, "tz": tz, "dashboard": api::dashboard(c, s)}).collect();
        return Ok(obj! {"tz": tz, "today": local_date(now, tz), "default_site": (c.env.cfg.sites.len() == 1).then(|| &c.env.cfg.sites[0]), "sites": l});
    }
    let site = &site_arg(c, a)?;
    let v = &site.view().await?;
    match name {
        "annotations" | "annotate" => notes::tool(name, a, site, v, tz, now, can(&who.role, "annotate").then(|| Writer::of(&who, true))).await,
        "overview" => overview(site, v, a, tz, now).await,
        "list" => list(site, v, a, tz, now).await,
        "agents" => agents(site, v, a, tz, now).await,
        "realtime" => {
            let r = api::realtime(site, v, now).await?;
            let pages: Vec<J> = r.list("pages").iter().map(|x| obj! {"path": x.s("key")}.with_opt("title", x.get("title")).with("visitors", x.i("visitors"))).collect();
            Ok(obj! {"site": &site.host, "tz": tz, "as_of": local_iso(now, tz), "window_minutes": 5, "visitors": r.i("visitors"), "pages": pages})
        }
        "export_day" => export_day(site, v, a, tz, now).await,
        "query" => agentq::query(site, v, a, tz, now).await,
        _ => agentq::raw_export(site, v, a, tz, now, &who as &Who, &format!("{}/_a", c.req.origin)),
    }
}

fn site_arg<'a>(c: &'a Ctx<'_>, a: &J) -> Res<Site<'a>> {
    let sites: Vec<&str> = c.env.cfg.sites.iter().map(|s| &s[..]).collect();
    let with = |code: &'static str, message: String, hint: String| Err(E::Fail(Box::new(Fail { status: 400, code, message, hint, valid: Some(c.env.cfg.sites.clone()) })));
    let Some(s) = a.has("site").filter(|s| s.str() != Some("")) else {
        if sites.len() == 1 {
            return c.site(sites[0]);
        }
        return with("site_required", "This install counts several sites; name one.".into(), format!("Pass site, e.g. {{\"site\": \"{}\"}}.", sites[0]));
    };
    let Some(t) = s.str() else { return with("bad_argument", "site must be a string (a hostname).".into(), "Pass a hostname from valid_values.".into()) };
    let h = trim(t).to_lowercase();
    let h = h.strip_prefix("https://").or(h.strip_prefix("http://")).unwrap_or(&h);
    let h = h.split('/').next().unwrap_or("");
    if !sites.contains(&h) {
        return with("unknown_site", format!("{s} is not counted by this install."), "Use one of valid_values (the sites tool lists them).".into());
    }
    c.site(h)
}

/// period, from/to, granularity -> a query of the dashboard API, with its checks
pub fn range_arg(a: &J, filters: &[Filter]) -> Res<Q> {
    let p = a.has("period");
    if let Some(p) = p.filter(|p| p.str() != Some("custom") && !p.str().is_some_and(|s| PERIODS.contains(&s))) {
        let k = p.str().map_or_else(|| p.to_string(), str::to_lowercase);
        let k = k.strip_prefix("last ").map_or(k.clone(), |r| format!("last_{r}"));
        let near = NEAR.iter().find(|n| n.0 == k).map(|n| format!("Did you mean \"{}\"?", n.1));
        return bad_arg(format!("period {p} is not supported."), near.unwrap_or("Use one of valid_values, or from/to dates for a custom range.".into()), &PERIODS);
    }
    if a.get("from").is_some() != a.get("to").is_some() {
        return bad_arg("from and to go together.", "Give both local dates, e.g. {\"from\": \"2026-01-01\", \"to\": \"2026-03-31\"}, or a period.", &[]);
    }
    let fs: Vec<J> = filters.iter().map(|f| obj! {"dim": &f.dim, "value": &f.value}).collect();
    let q = obj! {"filters": fs}.with_opt("period", p).with_opt("from", a.get("from")).with_opt("to", a.get("to")).with_opt("granularity", a.has("granularity"));
    v1::read_query(&q).or_else(|e| bad_arg(e, "period one of valid_values, or from/to local dates YYYY-MM-DD (from <= to).", &PERIODS))
}
fn dim_arg(v: Option<&J>, what: &str, valid: &[&'static str]) -> Res<&'static str> {
    let d = v.and_then(J::str).map(str::to_lowercase);
    let d = d.as_deref().map(|d| ALIAS.iter().find(|a| a.0 == d).map_or(d, |a| a.1));
    match d.and_then(|d| valid.iter().find(|x| **x == d)) {
        Some(d) => Ok(d),
        None => bad_arg(format!("{what} {} is not a dimension{}.", show(v), if what == "dim" { "" } else { " you can filter by" }), "Use one of valid_values.", valid),
    }
}
fn filters_arg(a: &J) -> Res<Vec<Filter>> {
    let pairs: Vec<(Option<J>, Option<J>)> = match a.has("filters") {
        None => vec![],
        Some(J::Arr(v)) => v.iter().map(|x| (x.get("dim").cloned(), x.get("value").cloned())).collect(),
        Some(J::Obj(o)) => o.iter().map(|(k, v)| (Some(J::from(k)), Some(v.clone()))).collect(),
        _ => return bad_arg("filters must be an object {dimension: value}.", "Example: {\"path\": \"/about/\"}.", &[]),
    };
    let mut out: Vec<Filter> = Vec::new();
    for (k, v) in pairs {
        let dim = dim_arg(k.as_ref(), "filter dimension", &v1::filter_dims())?;
        let Some(value) = v.as_ref().and_then(J::str) else { return bad_arg(format!("filter {dim}: the value must be a string."), "\"\" means none / direct.", &[]) };
        if out.iter().any(|f| f.dim == dim) {
            return bad_arg(format!("filter {dim} given twice."), "One value per dimension.", &[]);
        }
        out.push(Filter { dim: dim.into(), value: value.into() });
    }
    Ok(out)
}
fn int_arg(a: &J, name: &str, def: i64, max: i64) -> Res<i64> {
    match a.has(name) {
        None => Ok(def),
        Some(v) => v.num().filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= max as f64).map_or_else(|| bad_arg(format!("{name} must be an integer 1-{max}."), format!("Default {def}."), &[]), |n| Ok(n as i64)),
    }
}

// -------------------------------------------------------------------------------------------- shapes

fn pct(a: i64, b: i64) -> Option<f64> {
    (b != 0).then(|| round1(100.0 * a as f64 / b as f64))
}
fn nice(t: &J) -> J {
    let n = t.i("sessions");
    obj! {"visitors": t.i("visitors"), "pageviews": t.i("pageviews"), "sessions": n, "bounce_rate_pct": pct(t.i("bounces"), n),
        "avg_visit_s": (n != 0).then(|| round(t.i("duration_us") as f64 / n as f64 / 1e6)), "events": t.i("events")}
}
fn by_events(dim: &str) -> bool {
    dim == "event_name" || is_link(dim)
}
/// list rows with named fields; link rows count clicks only
fn keyed(dim: &str, rows: &[&J], total: i64) -> Vec<J> {
    let link = is_link(dim);
    rows.iter().map(|r| {
        let k = if dim == "path" { "path" } else if link { "url" } else { "key" };
        let mut o = J::Obj(vec![(k.into(), J::from(if r.s("key").is_empty() { "(none)" } else { r.s("key") }))]);
        o = o.with_opt("title", r.get("title")).with_opt("via", r.get("dim"));
        if !link {
            o.set("visitors", r.i("visitors"));
        }
        if by_events(dim) {
            o.set(if link { "clicks" } else { "events" }, r.i("events"));
        } else {
            o.set("pageviews", r.i("pageviews"));
        }
        if total != 0 {
            o.set("share_pct", pct(if by_events(dim) { r.i("events") } else { r.i("visitors") }, total));
        }
        o
    }).collect()
}
fn period_out(q: &Q, r: &J) -> J {
    obj! {"name": &q.period, "from": r.s("from"), "to": r.s("to"), "days": r.i("days"), "granularity": r.s("granularity")}
}
fn filters_out(o: J, fs: &[Filter]) -> J {
    if fs.is_empty() { o } else { o.with("filters", J::Obj(fs.iter().map(|f| (f.dim.clone(), J::from(&f.value))).collect())) }
}

// --------------------------------------------------------------------------------------------- tools

async fn overview(site: &Site<'_>, view: &View, a: &J, tz: &str, now: i64) -> Res<J> {
    let fs = filters_arg(a)?;
    let q = range_arg(a, &fs)?;
    let o = api::overview(site, view, &v1::OvReq { q: q.clone(), rt: false, have: None }, tz, now, true).await?;
    let null = J::Null;
    let g = |k: &str| o.get(k).unwrap_or(&null);
    let (t, p, r) = (g("totals"), g("prev"), g("range"));
    let (v, pv) = (t.i("visitors"), p.i("visitors"));
    let change = |k: &str| {
        let (c, p) = (t.i(k), p.i(k));
        obj! {"now": c, "before": p, "diff": c - p, "pct": pct(c - p, p)}
    };
    let gran = r.s("granularity");
    let here = &local_iso(now, tz)[..13];
    let (unit, cut) = match gran {
        "hour" => ("hour", 11..16),
        "day" => ("date", 0..10),
        "month" => ("month", 0..7),
        g => (g, 0..10),
    };
    let series: Vec<J> = o.list("series").iter().enumerate().filter(|(_, x)| gran != "hour" || x.s("t")[..13] <= *here).map(|(i, x)| {
        J::Obj(vec![(unit.to_string(), J::from(&x.s("t")[cut.clone()]))]).with("visitors", x.i("visitors")).with("pageviews", x.i("pageviews")).with("previous_visitors", o.list("prevSeries").get(i).map_or(0, |y| y.i("visitors")))
    }).collect();
    let top = |d: &str| {
        let l = g("lists").get(d).map_or(&[][..], |l| l.list("rows"));
        let l: Vec<&J> = l.iter().filter(|r| d != "ref_host" || !r.s("key").is_empty()).take(5).collect();
        keyed(d, &l, v)
    };
    let mut cmp = obj! {"from": r.s("prevFrom"), "to": r.s("prevTo")};
    if r.b("partial") {
        cmp.set("clipped_to_same_time_of_day", true);
    }
    let drops = |k: &str| match g("dropped").get(k) {
        Some(J::Obj(m)) => J::Obj(m.iter().filter(|x| x.1.num() > Some(0.0)).cloned().collect()),
        _ => J::Null,
    };
    let ag = g("agents");
    let mut notes: Vec<String> = Vec::new();
    if pv == 0 && v >= SMALL {
        notes.push("The previous period has no data (0 visitors): there is nothing to compare with; compare days inside this period instead.".into());
    } else if v < SMALL || pv < SMALL {
        notes.push(format!("Small numbers ({v} vs {pv} visitors): changes of this size are mostly noise; do not draw conclusions from the percentage."));
    }
    notes.push("Visitors are counted per day: in a multi-day total a returning reader counts once per day.".into());
    notes.push(CH_NOTE.into());
    if drops("period").i("total") > 0 {
        notes.push("bots_dropped: hits not counted (ua = bot user agent, nojs = no JavaScript, asn = cloud network; ua/<name> = a listed bot by name).".into());
    }
    if ag.i("hits") > 0 || ag.i("events") > 0 {
        notes.push("ai_agents: AI agents and automated browsers that ran the tracker, counted apart; none of them is in totals. Use the agents tool for their pages.".into());
    }
    let anns: Vec<J> = o.list("annotations").iter().map(|n| obj! {"id": n.i("id"), "date": n.s("date")}.with_opt("time", n.get("time")).with("text", n.s("text")).with("by", n.s("by")).with("author", n.s("author"))).collect();
    let head = obj! {"site": &site.host, "tz": tz, "as_of": local_iso(now, tz), "period": period_out(&q, r), "compared_with": cmp};
    Ok(filters_out(head, &fs).with("totals", nice(t)).with("previous", nice(p))
        .with("change", obj! {"visitors": change("visitors"), "pageviews": change("pageviews"), "sessions": change("sessions")})
        .with("series", series)
        .with("top", obj! {"pages": top("path"), "channels": top("channel"), "referrers": top("ref_host"), "countries": top("country")})
        .with("annotations", anns)
        .with("bots_dropped", obj! {"period": drops("period"), "today": drops("today")})
        .with("ai_agents", agents_out(ag))
        .with("notes", notes))
}
fn page_row(x: &J) -> J {
    obj! {"path": x.s("key")}.with_opt("title", x.get("title")).with("page_views", x.i("hits")).with("agents", x.i("agents"))
}
fn agents_out(g: &J) -> J {
    if *g == J::Null {
        return obj! {"unavailable": "AI agents are not split by this filter (only a path filter applies to them)."};
    }
    let p = g.get("prev").cloned().unwrap_or(J::Null);
    if g.i("hits") + g.i("events") + p.i("hits") + p.i("events") == 0 {
        return obj! {"page_views": 0, "previous": obj! {"page_views": 0}};
    }
    let sum = |x: &J| obj! {"page_views": x.i("hits"), "events": x.i("events")}.with_opt("visitors", x.has("visitors"));
    let top: Vec<J> = g.list("top").iter().map(|x| obj! {"agent": x.s("key"), "name": x.s("name"), "page_views": x.i("hits")}.with_opt("events", (x.i("events") > 0).then(|| x.i("events"))).with_opt("visitors", x.has("visitors"))).collect();
    sum(g).with("previous", sum(&p)).with("top", top).with("distinct_agents", g.i("agents_total")).with("top_pages", g.list("pages").iter().map(page_row).collect::<Vec<_>>())
}

async fn list(site: &Site<'_>, view: &View, a: &J, tz: &str, now: i64) -> Res<J> {
    let dims: Vec<&'static str> = v1::list_dims().into_iter().filter(|d| !v1::AGENT_DIMS.contains(d)).collect();
    let dim = dim_arg(a.get("dim"), "dim", &dims)?;
    let fs = filters_arg(a)?;
    let q = range_arg(a, &fs)?;
    let limit = int_arg(a, "limit", 10, 100)?;
    if a.get("search").is_some_and(|s| s.str().is_none_or(|s| len16(s) > 200)) {
        return bad_arg("search must be a string of at most 200 chars.", "A case-insensitive substring of the key.", &[]);
    }
    let mut channel = None;
    if let Some(c) = a.has("channel") {
        let Some(k) = CHANNELS.iter().find(|x| c.str().is_some_and(|c| c.eq_ignore_ascii_case(x))) else { return bad_arg(format!("channel {c} is not a channel."), "Use one of valid_values.", &CHANNELS) };
        if dim != "channel" {
            return bad_arg("channel goes with dim \"channel\".", format!("Pass {{\"dim\": \"channel\", \"channel\": \"{k}\"}} for its referrers and mediums."), &[]);
        }
        channel = Some(k.to_string());
    }
    let x = v1::ListReq { q: q.clone(), dim: dim.into(), limit: limit as usize, search: a.s("search").into(), channel: channel.clone(), agent: None };
    let pg = api::list(site, view, &x, tz, now).await?;
    let rows: Vec<&J> = pg.list("rows").iter().collect();
    let sum: i64 = rows.iter().map(|r| if by_events(dim) { r.i("events") } else { r.i("visitors") }).sum();
    let what = if dim == "event_name" { "events" } else if by_events(dim) { "clicks" } else { "visitors" };
    let mut notes = vec![format!("Rows are ranked by {what}; {sum} counted in the shown rows.")];
    match dim {
        "country" => notes.push("Countries are ISO 3166-1 alpha-2 codes.".into()),
        "city" => notes.push("Cities come from the visitor's network location; filter by country to see one country's cities.".into()),
        "channel" if channel.is_some() => notes.push("Rows are this channel's referrer hosts (via ref_host) and utm_mediums (via utm_medium); filter by them with list/overview filters.".into()),
        "channel" => notes.push(CH_NOTE.into()),
        "outbound" | "download" => notes.push(format!("Only sites whose snippet has {} report these.", if dim == "outbound" { "data-outbound" } else { "data-files" })),
        _ => {}
    }
    let ranked: Vec<J> = keyed(dim, &rows, 0).into_iter().enumerate().map(|(i, r)| {
        let J::Obj(mut o) = r else { unreachable!() };
        o.insert(0, ("rank".into(), J::from(i + 1)));
        J::Obj(o)
    }).collect();
    let head = obj! {"site": &site.host, "tz": tz, "period": period_out(&q, pg.get("range").unwrap_or(&J::Null)), "dim": dim}.with_opt("channel", channel);
    Ok(filters_out(head, &fs).with("distinct_keys", pg.i("total")).with("shown", rows.len()).with("rows", ranked).with("notes", notes))
}

async fn agents(site: &Site<'_>, view: &View, a: &J, tz: &str, now: i64) -> Res<J> {
    let limit = int_arg(a, "limit", 10, 100)? as usize;
    if a.get("agent").is_some_and(|x| x.str().is_none_or(|x| x.is_empty() || len16(x) > 64)) {
        return bad_arg("agent must be an agent id.", "Call agents without `agent` and use a row's `agent` field.", &[]);
    }
    if a.get("path").is_some_and(|x| x.str().is_none()) {
        return bad_arg("path must be a string.", "A stored path, e.g. \"/posts/x\".", &[]);
    }
    let path = a.get("path").and_then(J::str);
    let fs: Vec<Filter> = path.iter().map(|p| Filter { dim: "path".into(), value: p.to_string() }).collect();
    let q = range_arg(a, &fs)?;
    let agent = a.get("agent").and_then(J::str).map(String::from);
    let get = async |dim: &str, limit: usize, agent: Option<String>| api::list(site, view, &v1::ListReq { q: q.clone(), dim: dim.into(), limit, search: String::new(), channel: None, agent }, tz, now).await;
    let ag = get("agent", if agent.is_some() { 1 } else { limit }, agent.clone()).await?;
    if let Some(g) = agent.as_ref().filter(|_| ag.list("rows").is_empty()) {
        let all = get("agent", 100, None).await?;
        return Err(E::Fail(Box::new(Fail { status: 400, code: "unknown_agent", message: format!("No hits from agent {} in this period.", J::from(g)), hint: "Use an id from valid_values (agents seen in this period), or a longer period.".into(),
            valid: Some(all.list("rows").iter().map(|x| x.s("key").to_string()).collect()) })));
    }
    let (pg, ev) = (get("agent_page", limit, agent.clone()).await?, get("agent_event", limit, agent.clone()).await?);
    let rows: Vec<J> = ag.list("rows").iter().map(|x| obj! {"agent": x.s("key"), "name": x.s("name"), "page_views": x.i("hits"), "events": x.i("events")}.with_opt("visitors", x.has("visitors"))).collect();
    let evs: Vec<J> = ev.list("rows").iter().map(|x| obj! {"event": x.s("key"), "count": x.i("hits"), "agents": x.i("agents")}).collect();
    Ok(obj! {"site": &site.host, "tz": tz, "period": period_out(&q, pg.get("range").unwrap_or(&J::Null))}.with_opt("agent", agent).with_opt("path", path)
        .with("agents", rows).with("distinct_agents", ag.i("total")).with("pages", pg.list("rows").iter().map(page_row).collect::<Vec<_>>()).with("distinct_pages", pg.i("total")).with("events", evs)
        .with("notes", strs(&["AI agents are counted apart from humans: none of these hits is in the visitors or pageviews of overview/list/query.",
            "An agent is named by its User-Agent (AgentCake's lists), a Web Bot Auth signer, or the tracker's automation signals (webdriver = navigator.webdriver; ua-rewritten = a User-Agent rewritten in an automated Chromium).",
            "Visitors: distinct agent browsers per day (the same daily-salted hash as human visitors), summed over days."])))
}

/// humble-day/1: one local day with every list
async fn export_day(site: &Site<'_>, view: &View, a: &J, tz: &str, now: i64) -> Res<J> {
    let today = local_date(now, tz);
    let yesterday = add_days(&today, -1);
    let given = a.has("date").cloned().unwrap_or(J::from(&yesterday));
    let Some(date) = given.str().filter(|d| is_day(d)) else { return bad_arg(format!("date {given} is not a local date."), format!("Use YYYY-MM-DD, e.g. \"{yesterday}\" (yesterday in {tz})."), &[]) };
    if *date > today[..] {
        return bad_arg(format!("date {date} is in the future (today is {today} in {tz})."), "Pick today or an earlier day.", &[]);
    }
    let limit = int_arg(a, "limit", 100, 1000)? as usize;
    let (from, to) = (local_midnight(date, tz), local_midnight(&add_days(date, 1), tz));
    let dims = v1::filter_dims();
    let mut qs = vec![v1::query(&site.host, tz, &[], from, to, None), v1::query(&site.host, tz, &[], from, to, None).with("group_by", "time:hour")];
    qs.extend(dims.iter().map(|d| v1::query(&site.host, tz, &[], from, to, Some((d, v1::order_of(d))))));
    let r: Vec<Vec<J>> = serve(site, view, &qs, Ask::default()).await?.rows.into_iter().map(Option::unwrap_or_default).collect();
    let hours: Vec<J> = (0..24).map(|h| {
        let h = format!("{h:02}");
        // two rows for the hour a clock change repeats: the later one counts, as in the original
        let x = r[1].iter().rev().find(|x| x.s("key").get(11..13) == Some(&h[..]));
        obj! {"hour": h, "visitors": x.map_or(0, |x| x.i("visitors")), "pageviews": x.map_or(0, |x| x.i("pageviews"))}
    }).collect();
    let (mut lists, mut distinct, mut cut) = (vec![], vec![], false);
    for (d, rows) in dims.iter().zip(&r[2..]) {
        let all: Vec<&J> = rows.iter().filter(|x| *d != "event_name" || !x.s("key").is_empty()).collect();
        cut |= all.len() > limit;
        distinct.push((d.to_string(), J::from(all.len())));
        lists.push((d.to_string(), J::Arr(all.iter().take(limit).map(|x| obj! {"key": x.s("key"), "visitors": x.i("visitors"), "pageviews": x.i("pageviews"), "events": x.i("events")}).collect())));
    }
    Ok(obj! {"format": "humble-day/1", "site": &site.host, "tz": tz, "date": date, "from": local_iso(from, tz), "to": local_iso(to, tz), "complete": to <= now,
        "totals": nice(r[0].first().unwrap_or(&J::Null)), "hours": hours, "lists": J::Obj(lists), "distinct_keys": J::Obj(distinct), "truncated": cut})
}
