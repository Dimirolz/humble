//! The MCP tools `query` (any slice) and `raw_export` (the raw files): src/core/agentq.ts.
use crate::core::{bad_arg, fail, Res};
use crate::js::{cmp16, len16, round, round1, strs, uri, J};
use hbrules::channels::{of_host, of_medium, CHANNELS};
use crate::keys::{can, Who};
use crate::mcp::{range_arg, show};
use crate::serve::{serve, Ask};
use crate::site::{Site, View};
use crate::time::{add_days, day_diff, local_date, weekday, DAY_US};
use crate::v1::{self, bucket_offsets, ranges, MAX_DAYS};
use crate::{obj, raw};

const TIME: [&str; 6] = ["hour", "day", "week", "month", "hour_of_day", "weekday"];
const METRICS: [&str; 6] = ["visitors", "pageviews", "sessions", "bounce_rate", "avg_visit_s", "events"];
const OPS: [&str; 5] = ["eq", "neq", "in", "contains", "prefix"];
const DIM_ALIAS: &[(&str, &str)] = &[("page", "path"), ("pages", "path"), ("url", "path"), ("pathname", "path"), ("referrer", "ref_host"), ("referrers", "ref_host"), ("referer", "ref_host"), ("source", "ref_host"), ("referrer_path", "ref_path"),
    ("campaign", "utm_campaign"), ("medium", "utm_medium"), ("entry", "entry_page"), ("landing_page", "entry_page"), ("exit", "exit_page"), ("event", "event_name"), ("hostname", "host"), ("countries", "country"), ("device_type", "device"),
    ("screen", "device"), ("properties", "props"), ("prop", "props"), ("channels", "channel"), ("hour_of_week", "weekday"), ("day_of_week", "weekday"), ("dow", "weekday"), ("date", "day"), ("hourly", "hour"), ("daily", "day"),
    ("weekly", "week"), ("monthly", "month"), ("time", "day")];
const METRIC_ALIAS: &[(&str, &str)] = &[("visits", "sessions"), ("unique_visitors", "visitors"), ("uniques", "visitors"), ("users", "visitors"), ("views", "pageviews"), ("page_views", "pageviews"), ("bounce", "bounce_rate"), ("bounces", "bounce_rate"),
    ("bounce_rate_pct", "bounce_rate"), ("duration", "avg_visit_s"), ("visit_duration", "avg_visit_s"), ("avg_duration", "avg_visit_s"), ("time_on_site", "avg_visit_s"), ("count", "events"), ("conversions", "events")];
const OP_ALIAS: &[(&str, &str)] = &[("=", "eq"), ("==", "eq"), ("equals", "eq"), ("is", "eq"), ("!=", "neq"), ("<>", "neq"), ("not", "neq"), ("is_not", "neq"), ("one_of", "in"), ("any", "in"), ("like", "contains"), ("includes", "contains"),
    ("starts_with", "prefix"), ("startswith", "prefix")];
const MAX_ROWS: i64 = 1000;
const MAX_HOURS_DAYS: i64 = 31;
const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

type M = v1::M;
#[derive(Clone)]
struct Row {
    key: String,
    m: M,
}
struct Filter {
    dim: &'static str,
    op: &'static str,
    values: Vec<String>,
}

fn alias<'a>(t: &[(&str, &'static str)], s: &'a str) -> &'a str {
    t.iter().find(|a| a.0 == s).map_or(s, |a| a.1)
}
/// a stored dimension, plus `channel` for filters, plus the time buckets for groups
fn dims(time: bool) -> Vec<&'static str> {
    let mut d = v1::filter_dims();
    d.extend(["ref_path", "props", "channel"]);
    if time {
        d.extend(TIME);
    }
    d
}
fn dim_of(v: Option<&J>, valid: &[&'static str], what: &str) -> Res<&'static str> {
    let Some(s) = v.and_then(J::str) else { return bad_arg(format!("{what} must be a string."), "Use one of valid_values.", valid) };
    let low = s.to_lowercase();
    let d = alias(DIM_ALIAS, &low);
    if let Some(x) = valid.iter().find(|x| **x == d) {
        return Ok(x);
    }
    let near = valid.iter().find(|x| x.starts_with(d) || d.starts_with(**x)).or_else(|| valid.iter().find(|x| x.contains(d) || d.contains(**x)));
    bad_arg(format!("{what} {} is not supported.", J::from(s)), near.map_or("Use one of valid_values.".into(), |n| format!("Did you mean \"{n}\"?")), valid)
}
fn metric_of(v: &J) -> Res<&'static str> {
    let low = v.str().map(str::to_lowercase).unwrap_or_default();
    let k = alias(METRIC_ALIAS, &low);
    match METRICS.iter().find(|m| **m == k) {
        Some(m) => Ok(m),
        None => bad_arg(format!("metric {v} is not supported."), "Use metrics from valid_values; ratios like views per visit are pageviews / sessions.", &METRICS),
    }
}
fn metrics_of(v: Option<&J>) -> Res<Vec<&'static str>> {
    let one;
    let l = match v {
        None => return Ok(vec!["visitors", "pageviews"]),
        Some(J::Arr(a)) if !a.is_empty() => &a[..],
        Some(s @ J::Str(_)) => {
            one = [s.clone()];
            &one[..]
        }
        _ => return bad_arg("metrics must be a non-empty array of metric names.", "Example: [\"visitors\", \"bounce_rate\"].", &METRICS),
    };
    let mut out = Vec::new();
    for m in l {
        let m = metric_of(m)?;
        if !out.contains(&m) {
            out.push(m);
        }
    }
    Ok(out)
}
fn filters_of(v: Option<&J>) -> Res<Vec<Filter>> {
    let l: Vec<J> = match v {
        None => return Ok(vec![]),
        Some(J::Arr(a)) => a.clone(),
        Some(J::Obj(o)) => o.iter().map(|(k, x)| if x.arr().is_some() { obj! {"dim": k, "op": "in", "values": x} } else { obj! {"dim": k, "value": x} }).collect(),
        _ => vec![J::Null],
    };
    if l.len() > 12 {
        return bad_arg("at most 12 filters.", "Combine values of one dimension with op in.", &[]);
    }
    let valid = dims(false);
    let mut out = Vec::new();
    for f in &l {
        if !matches!(f, J::Obj(_) | J::Arr(_)) {
            return bad_arg("each filter is an object {dim, op?, value | values}.", "Example: {\"dim\": \"country\", \"value\": \"DE\"}.", &[]);
        }
        let dim = dim_of(f.get("dim"), &valid, "filter dim")?;
        let vals = f.get("values").and_then(J::arr);
        let op0 = f.has("op").map_or(if vals.is_some() { "in".into() } else { "eq".into() }, |o| o.str().map_or_else(|| o.to_string(), str::to_lowercase));
        let k = alias(OP_ALIAS, &op0);
        let Some(op) = OPS.iter().find(|o| **o == k) else {
            let hint = if op0 == "not_in" || op0 == "nin" { "Use one neq filter per excluded value." } else { "Use one of valid_values." };
            return bad_arg(format!("op {} is not supported.", show(f.get("op"))), hint, &OPS);
        };
        let one = f.has("value").map(std::slice::from_ref);
        let given = if *op == "in" { vals.or(if f.has("values").is_some() { None } else { one }) } else { one.or(vals.filter(|v| v.len() == 1)) };
        let values: Option<Vec<String>> = given.filter(|v| (1..=500).contains(&v.len())).and_then(|v| v.iter().map(|x| x.str().filter(|s| len16(s) <= 1000).map(String::from)).collect());
        let Some(mut values) = values else {
            return bad_arg(format!("filter {dim}: {}.", if *op == "in" { "values must be 1-500 strings" } else { "value must be a string" }), "\"\" means none (no referrer, no campaign).", &[]);
        };
        if dim == "channel" {
            if *op != "eq" && *op != "in" {
                return bad_arg("a channel filter takes op eq or in.", "Example: {\"dim\": \"channel\", \"value\": \"Search\"}.", &[]);
            }
            for x in &mut values {
                let low = x.to_lowercase();
                let Some(c) = CHANNELS.iter().find(|c| c.to_lowercase() == low || (low == "ai" && **c == "AI assistants")) else { return bad_arg(format!("channel {} is not a channel.", J::from(&*x)), "Use one of valid_values.", &CHANNELS) };
                if *c == "Direct" {
                    let rest: Vec<&str> = CHANNELS.iter().copied().filter(|c| *c != "Direct").collect();
                    return bad_arg("Direct cannot be a filter: a hit without a referrer is also every page after the first of a visit.",
                        "Use group_by channel (Direct is the remainder there), or filter {dim: \"ref_host\", value: \"\"} knowing it matches inner pages too, or raw_export.", &rest);
                }
                *x = c.to_string();
            }
        }
        out.push(Filter { dim, op, values });
    }
    Ok(out)
}

fn metrics_out(o: &mut J, m: &M, ms: &[&str]) {
    let n = m.sessions as f64;
    for k in ms {
        match *k {
            "visitors" => o.set(k, m.visitors),
            "pageviews" => o.set(k, m.pageviews),
            "sessions" => o.set(k, m.sessions),
            "events" => o.set(k, m.events),
            "bounce_rate" => o.set(k, (n > 0.0).then(|| round1(100.0 * m.bounces as f64 / n))),
            _ => o.set(k, (n > 0.0).then(|| round(m.duration_us as f64 / n / 1e6))),
        }
    }
}
fn sort_val(m: &M, k: &str) -> f64 {
    let per = |x: i64| if m.sessions > 0 { x as f64 / m.sessions as f64 } else { -1.0 };
    match k {
        "visitors" => m.visitors as f64,
        "pageviews" => m.pageviews as f64,
        "sessions" => m.sessions as f64,
        "events" => m.events as f64,
        "bounce_rate" => per(m.bounces),
        _ => per(m.duration_us),
    }
}
fn core_filter(dim: &str, op: &str, values: &[String]) -> J {
    obj! {"dim": dim, "op": op, "values": strs(values)}
}
/// the core filter sets (their results are added) that match these channels; none: nothing matches
fn channel_sets(chs: &[&str], hosts: &[String], mediums: &[String]) -> Vec<Vec<J>> {
    let own = |v: &[String], f: fn(&str) -> &'static str| v.iter().filter(|x| !x.is_empty() && chs.contains(&f(x))).cloned().collect::<Vec<_>>();
    let (h, m) = (own(hosts, of_host), own(mediums, of_medium));
    let mut out = Vec::new();
    if !h.is_empty() {
        out.push(vec![core_filter("utm_medium", "eq", &[String::new()]), core_filter("ref_host", "in", &h)]);
    }
    if !m.is_empty() {
        out.push(vec![core_filter("utm_medium", "in", &m)]);
    }
    out
}
fn first_date(view: &View, q: &v1::Q, tz: &str) -> Option<String> {
    // the local date at the start of the first stored UTC day
    (q.period == "all").then(|| view.oldest()).flatten().map(|t| local_date(t.div_euclid(DAY_US) * DAY_US, tz))
}

pub async fn query(site: &Site<'_>, view: &View, a: &J, tz: &str, now: i64) -> Res<J> {
    let group = match a.has("group_by").filter(|g| g.str() != Some("")) {
        None => None,
        g => Some(dim_of(g, &dims(true), "group_by")?),
    };
    let metrics = metrics_of(a.has("metrics"))?;
    let filters = filters_of(a.has("filters"))?;
    if filters.iter().filter(|f| f.dim == "channel").count() > 1 {
        return bad_arg("one channel filter at most.", "Name several channels in one filter: {\"dim\": \"channel\", \"op\": \"in\", \"values\": [\"Search\", \"Social\"]}.", &[]);
    }
    let order = match a.has("order_by") {
        Some(o) => metric_of(o)?,
        None if group == Some("event_name") || (group == Some("props") && !metrics.contains(&"visitors")) => "events",
        None => metrics[0],
    };
    let limit = match a.has("limit") {
        None => 25,
        Some(l) => match l.num().filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= MAX_ROWS as f64) {
            Some(n) => n as usize,
            None => return bad_arg(format!("limit must be an integer 1-{MAX_ROWS}."), "Default 25.", &[]),
        },
    };
    let ra = obj! {}.with_opt("period", a.get("period")).with_opt("from", a.get("from")).with_opt("to", a.get("to"));
    let q = range_arg(&ra, &[])?;
    let r = ranges(&q, tz, now, first_date(view, &q, tz).as_deref());
    if group == Some("hour") && r.days > MAX_HOURS_DAYS {
        return bad_arg(format!("group_by hour covers at most {MAX_HOURS_DAYS} days (this range has {}).", r.days), "Use hour_of_day for a daily profile, or day.", &TIME);
    }
    let ch_filter = filters.iter().find(|f| f.dim == "channel");
    if group == Some("channel") && ch_filter.is_some() {
        return bad_arg("group_by channel with a channel filter says nothing new.", "Drop one of them.", &[]);
    }
    let ask = async |qs: &[J]| -> Res<Vec<Vec<J>>> {
        if qs.is_empty() {
            return Ok(vec![]);
        }
        Ok(serve(site, view, qs, Ask::default()).await?.rows.into_iter().map(Option::unwrap_or_default).collect())
    };
    let base = |fs: &[J], g: Option<&str>, ord: &str| {
        let q = v1::query(&site.host, tz, fs, r.from_us, r.to_us, None);
        match g {
            Some(g) => q.with("group_by", g).with("order_by", ord).with("limit", 0),
            None => q,
        }
    };
    let mut notes: Vec<String> = Vec::new();

    // which referrer hosts and utm_mediums the range has: only a channel needs them
    let (mut hosts, mut mediums) = (vec![], vec![]);
    if group == Some("channel") || ch_filter.is_some() {
        let k = |v: &[J]| v.iter().map(|x| x.s("key").to_string()).collect::<Vec<_>>();
        let x = ask(&[base(&[core_filter("utm_medium", "eq", &[String::new()])], Some("ref_host"), "visitors"), base(&[], Some("utm_medium"), "visitors")]).await?;
        (hosts, mediums) = (k(&x[0]), k(&x[1]));
    }
    let mut sets: Vec<Vec<J>> = vec![vec![]];
    let mut empty = false;
    for f in &filters {
        if f.dim != "channel" {
            sets.iter_mut().for_each(|s| s.push(core_filter(f.dim, f.op, &f.values)));
            continue;
        }
        let cs = channel_sets(&f.values.iter().map(|s| &s[..]).collect::<Vec<_>>(), &hosts, &mediums);
        empty |= cs.is_empty();
        if cs.len() > 1 {
            notes.push("This channel is reached both by referrer and by utm_medium; the two parts are added, so a visitor who came both ways counts twice.".into());
        }
        sets = sets.iter().flat_map(|s| cs.iter().map(move |c| [&s[..], &c[..]].concat())).collect();
    }
    let time = group.filter(|g| TIME.contains(g));
    let core_group = match (group, time) {
        (_, Some("hour" | "hour_of_day")) => Some("time:hour"),
        (_, Some(_)) => Some("time:day"),
        (Some("channel"), _) => None,
        (g, _) => g,
    };
    let by = if order == "events" { "events" } else { "visitors" };
    // (what, query): totals, rows, or a channel's part
    let mut qs: Vec<(&str, J)> = Vec::new();
    if !empty {
        qs.extend(sets.iter().map(|s| ("totals", base(s, None, by))));
        if let Some(g) = core_group {
            qs.extend(sets.iter().map(|s| ("rows", base(s, Some(g), by))));
        }
        if group == Some("channel") {
            for c in CHANNELS.iter().filter(|c| **c != "Direct") {
                let cs = channel_sets(&[c], &hosts, &mediums);
                qs.extend(sets.iter().flat_map(|s| cs.iter().map(move |x| [&s[..], &x[..]].concat())).map(|f| (*c, base(&f, None, by))));
            }
        }
    }
    let res = ask(&qs.iter().map(|q| q.1.clone()).collect::<Vec<_>>()).await?;
    let part = |id: &str| qs.iter().zip(&res).filter(move |x| x.0 .0 == id).flat_map(|x| x.1).map(|j| Row { key: j.s("key").into(), m: M::of(j) }).collect::<Vec<_>>();
    let sum = |v: &[Row]| v.iter().fold(M::default(), |mut t, r| {
        t.add(&r.m);
        t
    });
    let totals = sum(&part("totals"));

    let mut rows: Vec<Row> = Vec::new();
    if core_group.is_some() {
        let mut at = std::collections::HashMap::new();
        for x in part("rows") {
            let i = *at.entry(x.key.clone()).or_insert(rows.len());
            if i == rows.len() { rows.push(x) } else { rows[i].m.add(&x.m) }
        }
    } else if group == Some("channel") {
        let mut other = M::default();
        for c in CHANNELS.iter().filter(|c| **c != "Direct") {
            let m = sum(&part(c));
            other.add(&m);
            if m.visitors != 0 || m.pageviews != 0 || m.events != 0 {
                rows.push(Row { key: c.to_string(), m });
            }
        }
        let left = |a: i64, b: i64| (a - b).max(0);
        let m = M { visitors: left(totals.visitors, other.visitors), pageviews: left(totals.pageviews, other.pageviews), sessions: left(totals.sessions, other.sessions), bounces: left(totals.bounces, other.bounces),
            duration_us: left(totals.duration_us, other.duration_us), events: left(totals.events, other.events) };
        if m.visitors != 0 || m.pageviews != 0 || m.events != 0 {
            rows.push(Row { key: "Direct".into(), m });
        }
        notes.push("Channel rows are visits by their landing hit's referrer or utm_medium; Direct = everything else (totals minus the other channels). A reader who came from two channels in a day counts in both.".into());
    }

    let mut distinct = 0;
    let mut out: Vec<J> = Vec::new();
    if let Some(t) = time {
        let hourly = t == "hour" || t == "hour_of_day";
        let cut = |k: &str| k.get(..if hourly { 13 } else { 10 }).unwrap_or(k).to_string();
        // a repeated key (the hour a clock change repeats): the later one counts, as in the original
        let find = |k: &str| rows.iter().rev().find(|x| cut(&x.key) == k).map(|x| x.m).unwrap_or_default();
        let mut b: Vec<Row> = Vec::new();
        match t {
            "hour" => b.extend((0..r.days).flat_map(|d| (0..24).map(move |h| (d, h))).map(|(d, h)| {
                let k = format!("{}T{h:02}", add_days(&r.from, d));
                Row { m: find(&k), key: k + ":00" }
            })),
            "day" => b.extend((0..r.days).map(|d| add_days(&r.from, d)).map(|k| Row { m: find(&k), key: k })),
            "week" | "month" => b.extend(bucket_offsets(&r.from, r.days, t).into_iter().map(|(s, e)| {
                let d = add_days(&r.from, s);
                Row { key: if t == "month" { d[..7].into() } else { d }, m: sum(&(s..e).map(|d| Row { key: String::new(), m: find(&add_days(&r.from, d)) }).collect::<Vec<_>>()) }
            })),
            _ => {
                let names: Vec<String> = if t == "weekday" { WEEKDAYS.map(String::from).to_vec() } else { (0..24).map(|h| h.to_string()).collect() };
                b.extend(names.into_iter().map(|key| Row { key, m: M::default() }));
                for x in &rows {
                    let i = if t == "weekday" { (weekday(&x.key[..10]) + 6) % 7 } else { x.key[11..13].parse().unwrap_or(0) };
                    b[i as usize].m.add(&x.m);
                }
            }
        }
        if t != "hour" && t != "day" {
            notes.push("Buckets sum days: visitors here are visitor-days (a reader on 3 days counts 3 times).".into());
        }
        if t == "week" {
            notes.push("Weeks start on Monday; the first and last may be partial (clipped to the range).".into());
        }
        distinct = b.len();
        for x in b.iter().take(MAX_ROWS as usize) {
            let mut o = J::Obj(vec![(t.to_string(), if t == "hour_of_day" { J::from(x.key.parse::<i64>().unwrap_or(0)) } else { J::from(&x.key) })]);
            metrics_out(&mut o, &x.m, &metrics);
            out.push(o);
        }
    } else if let Some(g) = group {
        rows.retain(|x| g != "event_name" || !x.key.is_empty());
        rows.sort_by(|x, y| sort_val(&y.m, order).total_cmp(&sort_val(&x.m, order)).then_with(|| cmp16(&x.key, &y.key)));
        distinct = rows.len();
        for x in rows.iter().take(limit) {
            let mut o = J::Obj(vec![(g.to_string(), J::from(if x.key.is_empty() { "(none)" } else { &x.key }))]);
            metrics_out(&mut o, &x.m, &metrics);
            out.push(o);
        }
        if distinct > limit {
            notes.push(format!("Showing {limit} of {distinct} rows; raise limit (max {MAX_ROWS}) for more."));
        }
    }
    if sets.len() > 1 && !notes.iter().any(|n| n.starts_with("This channel")) {
        notes.push("Visitors are summed over two filter parts: an upper bound.".into());
    }
    if group.is_some_and(|g| g != "event_name") && (order == "events" || metrics.contains(&"events")) {
        notes.push("events counts custom events (not pageviews).".into());
    }
    if empty {
        notes.push("No hit in this range matches the channel filter.".into());
    }
    let mut o = obj! {"site": &site.host, "tz": tz, "period": obj! {"name": &q.period, "from": &r.from, "to": &r.to, "days": r.days}}.with_opt("group_by", group).with("metrics", strs(&metrics));
    if !filters.is_empty() {
        o.set("filters", filters.iter().map(|f| {
            let x = obj! {"dim": f.dim, "op": f.op};
            if f.op == "in" { x.with("values", strs(&f.values)) } else { x.with("value", &f.values[0]) }
        }).collect::<Vec<_>>());
    }
    let mut t = obj! {};
    metrics_out(&mut t, &totals, &metrics);
    o.set("totals", t);
    if group.is_some() {
        o = o.with("distinct_keys", distinct).with("shown", out.len()).with("rows", out);
    }
    Ok(if notes.is_empty() { o } else { o.with("notes", notes) })
}

pub fn raw_export(site: &Site, view: &View, a: &J, tz: &str, now: i64, who: &Who, base: &str) -> Res<J> {
    if !can(&who.role, "raw") {
        return fail(403, "forbidden_scope", "The raw events need the owner key or a token with the raw scope; this token has no raw scope (aggregates only).",
            format!("Ask the owner to run `{} create --scope raw --name <agent>` and to register that token for you; until then, use query.", site.env.words.token));
    }
    let formats: Vec<&str> = raw::FORMATS.iter().map(|f| f.0).collect();
    let f = a.has("format").map_or(Some("parquet"), J::str);
    let Some(f) = f.filter(|f| formats.contains(f)) else { return bad_arg(format!("format {} is not supported.", show(a.get("format"))), "Use parquet unless your reader needs JSON lines.", &formats) };
    let month = J::from("30d");
    let period = a.has("period").or(if a.get("from").is_some() { None } else { Some(&month) });
    let q = range_arg(&obj! {}.with_opt("period", period).with_opt("from", a.get("from")).with_opt("to", a.get("to")), &[])?;
    let r = ranges(&q, tz, now, first_date(view, &q, tz).as_deref());
    if r.days > MAX_DAYS {
        return bad_arg("range too long.", format!("At most {MAX_DAYS} days."), &[]);
    }
    let url = |d: &str| format!("{base}/api/v1/raw/{}/{d}.{f}", uri(&site.host));
    let days = day_diff(&r.from, &r.to) + 1;
    let duck = raw::duck(base, &site.host, &r.from, &r.to, f);
    let py = if f == "parquet" { duck.replace('\n', " ") } else { "...".into() };
    let mut o = obj! {"site": &site.host, "tz": tz, "period": obj! {"name": &q.period, "from": &r.from, "to": &r.to, "days": days}, "format": f,
        "auth": "Authorization: Bearer <your token> (the same token you use for this MCP); never put it in a URL you share.", "url_template": url("{YYYY-MM-DD}")};
    if days <= 7 {
        o.set("urls", (0..days).map(|i| url(&add_days(&r.from, i))).collect::<Vec<_>>());
    } else {
        o = o.with("first_url", url(&r.from)).with("last_url", url(&r.to));
    }
    Ok(o.with("duckdb", duck)
        .with("python", format!("import duckdb; con = duckdb.connect(); con.execute(\"\"\"{py}\"\"\"); print(con.sql(\"SELECT type, count(*) FROM events GROUP BY 1\"))"))
        .with("columns", "time (UTC), local_time (site tz wall clock), type (pageview|event), visitor (rotates each UTC day), session (visitor+start; 30 min inactivity), channel (hit with a referrer or utm_medium, else null), path, host, ref_host, ref_path, country, city, os, os_version, browser, browser_version, device, utm_medium, utm_source, utm_campaign, utm_content, utm_term, event_name, props (JSON text). Empty = null.")
        .with("notes", vec!["One file per local day; a day before the first event or with no events is a valid empty file; days after today are refused.".to_string(),
            "Session-level answers: GROUP BY session. A visit's channel is its first hit with a non-null channel; no such hit = Direct.".into(),
            "Visitors rotate daily (no cookies): a reader on two days is two visitor ids; count readers per day, never across days.".into(),
            format!("Each file is one request; {days} files for this range.")]))
}
