//! Port of src/core/v1.ts: the dashboard API. A request becomes core queries, their rows become the answer's shape.
//! The semantics (periods, the clipped previous range, buckets, lists) are described there and in docs/API.md.
use crate::channels;
use crate::js::{cmp16, len16, J};
use hbrules::channels::CHANNELS;
use crate::obj;
use crate::serve::hash64;
use crate::time::*;
use std::collections::HashMap;

pub const DIMS: [&str; 10] = ["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name"];
const MORE_DIMS: [&str; 9] = ["channel", "host", "utm_medium", "utm_campaign", "utm_term", "utm_content", "city", "browser_version", "os_version"];
pub const LINK_DIMS: [(&str, &str); 2] = [("outbound", "Outbound Link: Click"), ("download", "File Download")];
pub const AGENT_DIMS: [&str; 3] = ["agent", "agent_page", "agent_event"];
pub const PERIODS: [&str; 7] = ["today", "yesterday", "7d", "30d", "90d", "12mo", "all"];
const GRANS: [&str; 4] = ["hour", "day", "week", "month"];
const V1_VERSION: &str = "2";
const TOP: usize = 10;
const MAX_LIST: f64 = 1000.0;
/// the longest range: 10 years of days
pub const MAX_DAYS: i64 = 3660;
const CLIP_US: i64 = 300_000_000;

pub fn is_link(d: &str) -> bool {
    LINK_DIMS.iter().any(|x| x.0 == d)
}
/// every dimension the list call serves
pub fn list_dims() -> Vec<&'static str> {
    DIMS.iter().chain(&MORE_DIMS).copied().chain(LINK_DIMS.iter().map(|x| x.0)).chain(AGENT_DIMS).collect()
}
/// dimensions a filter can use
pub fn filter_dims() -> Vec<&'static str> {
    list_dims().into_iter().filter(|d| *d != "channel" && !is_link(d) && !AGENT_DIMS.contains(d)).collect()
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct M {
    pub visitors: i64,
    pub pageviews: i64,
    pub sessions: i64,
    pub bounces: i64,
    pub duration_us: i64,
    pub events: i64,
}
impl M {
    pub fn of(r: &J) -> M {
        M { visitors: r.i("visitors"), pageviews: r.i("pageviews"), sessions: r.i("sessions"), bounces: r.i("bounces"), duration_us: r.i("duration_us"), events: r.i("events") }
    }
    pub fn add(&mut self, o: &M) {
        self.add3(o);
        self.sessions += o.sessions;
        self.bounces += o.bounces;
        self.duration_us += o.duration_us;
    }
    /// visitors, pageviews and events only (the list numbers)
    pub fn add3(&mut self, o: &M) {
        self.visitors += o.visitors;
        self.pageviews += o.pageviews;
        self.events += o.events;
    }
    fn json(&self) -> J {
        obj! {"visitors": self.visitors, "pageviews": self.pageviews, "sessions": self.sessions, "bounces": self.bounces, "duration_us": self.duration_us, "events": self.events}
    }
}
#[derive(Clone, Debug, Default)]
pub struct Row {
    pub key: String,
    pub m: M,
    pub dim: Option<&'static str>,
    pub title: Option<String>,
}
impl Row {
    pub fn json(&self) -> J {
        obj! {"key": &self.key, "visitors": self.m.visitors, "pageviews": self.m.pageviews, "events": self.m.events}.with_opt("dim", self.dim).with_opt("title", self.title.clone())
    }
}
/// a result's rows
pub fn rows_of(r: &J) -> Vec<Row> {
    r.arr().unwrap_or(&[]).iter().map(|x| Row { key: x.s("key").to_string(), m: M::of(x), ..Row::default() }).collect()
}
fn first(r: &[Row]) -> M {
    r.first().map(|x| x.m).unwrap_or_default()
}

#[derive(Clone, Debug)]
pub struct Filter {
    pub dim: String,
    pub value: String,
}
#[derive(Clone, Debug)]
pub struct Q {
    pub period: String,
    pub from: String,
    pub to: String,
    pub gran: Option<String>,
    pub filters: Vec<Filter>,
}
impl Q {
    /// the path the agent numbers are cut to: Some(None) = all paths; None = a filter agents cannot follow
    pub fn agent_path(&self) -> Option<Option<&str>> {
        if self.filters.iter().any(|f| f.dim != "path") {
            return None;
        }
        Some(self.filters.first().map(|f| &f.value[..]))
    }
}

fn finest(days: i64) -> usize {
    if days <= 7 {
        0
    } else if days <= 800 {
        1
    } else {
        2
    }
}
fn rank(g: &str) -> usize {
    GRANS.iter().position(|x| *x == g).unwrap_or(0)
}

/// the shared part of a request body; Err: the 400's text
pub fn read_query(b: &J) -> Result<Q, String> {
    if !b.is_obj() {
        return Err("body: a JSON object".into());
    }
    let date = |k| b.get(k).and_then(J::str).filter(|s| is_date(s));
    let mut q = Q { period: String::new(), from: String::new(), to: String::new(), gran: None, filters: vec![] };
    if b.get("from").is_some() || b.get("to").is_some() {
        if b.get("period").is_some_and(|p| p.str() != Some("custom")) {
            return Err("period: leave it out (or \"custom\") with from/to".into());
        }
        let (Some(f), Some(t)) = (date("from"), date("to")) else { return Err("from, to: local dates YYYY-MM-DD in the site's time zone, both".into()) };
        if f > t {
            return Err("from: on or before to".into());
        }
        if day_diff(f, t) + 1 > MAX_DAYS {
            return Err(format!("from..to: at most {MAX_DAYS} days"));
        }
        (q.period, q.from, q.to) = ("custom".into(), f.into(), t.into());
    } else {
        let p = b.has("period").map_or(Some("7d"), J::str);
        q.period = p.filter(|p| PERIODS.contains(p)).ok_or_else(|| format!("period: {} (or from/to dates)", PERIODS.join(", ")))?.into();
    }
    if let Some(g) = b.has("granularity") {
        let g = g.str().filter(|g| GRANS.contains(g)).ok_or("granularity: hour, day, week or month")?;
        if q.period == "custom" {
            let days = day_diff(&q.from, &q.to) + 1;
            if rank(g) < finest(days) {
                return Err(format!("granularity: at least {} for {days} days", GRANS[finest(days)]));
            }
        }
        q.gran = Some(g.into());
    }
    let dims = filter_dims();
    let none = J::Arr(vec![]);
    let fs = b.has("filters").unwrap_or(&none).arr().filter(|f| f.len() <= dims.len()).ok_or("filters: an array, one per dimension")?;
    for f in fs {
        let dim = f.get("dim").and_then(J::str).filter(|d| dims.contains(d)).ok_or_else(|| format!("filters: {{dim, value}} with dim one of {}", dims.join(", ")))?;
        let value = f.get("value").and_then(J::str).filter(|v| len16(v) <= 1000).ok_or("filters: value a string (\"\" = none), at most 1000 chars")?;
        if q.filters.iter().any(|x| x.dim == dim) {
            return Err("filters: one value per dimension".into());
        }
        q.filters.push(Filter { dim: dim.into(), value: value.into() });
    }
    Ok(q)
}

pub struct ListReq {
    pub q: Q,
    pub dim: String,
    pub limit: usize,
    pub search: String,
    pub channel: Option<String>,
    pub agent: Option<String>,
}
pub struct OvReq {
    pub q: Q,
    pub rt: bool,
    pub have: Option<String>,
}

/// test mode only: the clock the request asks for
pub fn read_now(v: Option<&J>, test: bool) -> Result<Option<i64>, String> {
    match v.filter(|v| test && **v != J::Null) {
        None => Ok(None),
        Some(v) => v.num().filter(|n| *n >= 0.0).map(|n| Some(n as i64)).ok_or("now: µs since the epoch".into()),
    }
}
pub fn parse_overview(b: &J) -> Result<OvReq, String> {
    let q = read_query(b)?;
    let have = match b.has("have") {
        None => None,
        Some(h) => Some(h.str().filter(|h| len16(h) <= 64).ok_or("have: the etag of a previous answer")?.to_string()),
    };
    Ok(OvReq { q, rt: b.b("rt"), have })
}
pub fn parse_list(b: &J) -> Result<ListReq, String> {
    let q = read_query(b)?;
    let dims = list_dims();
    let dim = b.get("dim").and_then(J::str).filter(|d| dims.contains(d)).ok_or_else(|| format!("dim: one of {}", dims.join(", ")))?;
    let limit = b.has("limit").map_or(Some(200.0), J::num).filter(|n| n.fract() == 0.0 && (1.0..=MAX_LIST).contains(n)).ok_or("limit: 1-1000")?;
    let search = b.has("search").map_or(Some(""), J::str).filter(|s| len16(s) <= 200).ok_or("search: a string, at most 200 chars")?;
    let channel = match b.has("channel") {
        None => None,
        Some(c) => Some(c.str().filter(|c| dim == "channel" && CHANNELS.contains(c)).ok_or_else(|| format!("channel: with dim channel, one of {} (its referrers and mediums)", CHANNELS.join(", ")))?.to_string()),
    };
    let of_agents = AGENT_DIMS.contains(&dim);
    let agent = match b.has("agent") {
        None => None,
        Some(a) => Some(a.str().filter(|a| of_agents && !a.is_empty() && len16(a) <= 64).ok_or("agent: with dim agent, agent_page or agent_event, an agent id (the key of a dim agent row)")?.to_string()),
    };
    if of_agents && q.agent_path().is_none() {
        return Err("filters: the agent lists take a path filter only".into());
    }
    Ok(ListReq { dim: dim.into(), limit: limit as usize, search: search.into(), channel, agent, q })
}

// ------------------------------------------------------------------------------------------ planning

#[derive(Clone, Debug)]
pub struct Ranges {
    pub period: String,
    pub from: String,
    pub to: String,
    pub prev_from: String,
    pub prev_to: String,
    pub days: i64,
    pub gran: &'static str,
    pub partial: bool,
    pub tz: String,
    pub from_us: i64,
    pub to_us: i64,
    pub prev_from_us: i64,
    pub prev_clip_us: i64,
}
impl Ranges {
    pub fn json(&self) -> J {
        obj! {"period": &self.period, "from": &self.from, "to": &self.to, "prevFrom": &self.prev_from, "prevTo": &self.prev_to, "days": self.days, "granularity": self.gran, "partial": self.partial, "tz": &self.tz}
    }
}

/// A query's local dates; `first`: the site's first local date with data (period "all").
pub fn ranges(q: &Q, tz: &str, now: i64, first: Option<&str>) -> Ranges {
    let today = local_date(now, tz);
    let (mut from, mut to) = (today.clone(), today.clone());
    match &q.period[..] {
        "today" => {}
        "yesterday" => {
            from = add_days(&today, -1);
            to = from.clone();
        }
        "7d" => from = add_days(&today, -6),
        "30d" => from = add_days(&today, -29),
        "90d" => from = add_days(&today, -89),
        "12mo" => from = month_start(&today, -11),
        "all" => {
            if let Some(f) = first.filter(|f| **f < today[..]) {
                from = if day_diff(f, &today) < MAX_DAYS { f.to_string() } else { add_days(&today, 1 - MAX_DAYS) };
            }
        }
        _ => (from, to) = (q.from.clone(), q.to.clone()),
    }
    let days = day_diff(&from, &to) + 1;
    let auto = if days == 1 {
        "hour"
    } else if days <= 62 {
        "day"
    } else if days <= 200 {
        "week"
    } else {
        "month"
    };
    let gran = q.gran.as_ref().map_or(auto, |g| GRANS[rank(g).max(finest(days))]);
    let prev_from = add_days(&from, -days);
    let from_us = local_midnight(&from, tz);
    let prev_from_us = local_midnight(&prev_from, tz);
    let partial = to >= today;
    // the same time of day, `days` local days earlier (rounded down to 5 minutes)
    let elapsed = (now - local_midnight(&today, tz)).div_euclid(CLIP_US) * CLIP_US;
    let prev_clip_us = if !partial {
        from_us
    } else if from > today {
        prev_from_us
    } else {
        from_us.min(local_midnight(&add_days(&today, -days), tz) + elapsed)
    };
    Ranges {
        period: q.period.clone(),
        prev_to: add_days(&from, -1),
        to_us: local_midnight(&add_days(&to, 1), tz),
        tz: tz.into(),
        from, to, prev_from, days, gran, partial, from_us, prev_from_us, prev_clip_us,
    }
}

/// a range's buckets as day offsets [start, end), cut at Mondays (week) or the 1st (month)
pub fn bucket_offsets(from: &str, days: i64, g: &str) -> Vec<(i64, i64)> {
    if g == "hour" || g == "day" {
        return (0..days).map(|i| (i, i + 1)).collect();
    }
    let (mut out, mut s) = (Vec::new(), 0);
    for i in 1..=days {
        let d = add_days(from, i);
        if i == days || (if g == "week" { weekday(&d) == 1 } else { d.ends_with("-01") }) {
            out.push((s, i));
            s = i;
        }
    }
    out
}

/// the series of a range: (bucket start, numbers), zeros included. The previous period takes the buckets of the current
/// one, so that both have the same number of them
fn series(from: &str, offs: &[(i64, i64)], g: &str, rows: &[Row]) -> Vec<(String, M)> {
    let n = if g == "hour" { 13 } else { 10 }; // a :30 zone still lands in its hour
    let mut by: HashMap<&str, M> = HashMap::new();
    for r in rows {
        by.entry(r.key.get(..n).unwrap_or(&r.key)).or_default().add(&r.m);
    }
    let mut out = Vec::new();
    for &(a, b) in offs {
        let d = add_days(from, a);
        if g == "hour" {
            for h in 0..24 {
                let k = format!("{d}T{h:02}");
                out.push((k.clone() + ":00", by.get(&k[..]).copied().unwrap_or_default()));
            }
            continue;
        }
        let mut m = M::default();
        for i in a..b {
            if let Some(x) = by.get(&add_days(from, i)[..]) {
                m.add(x);
            }
        }
        out.push((d + "T00:00", m));
    }
    out
}

pub struct Page {
    pub rows: Vec<Row>,
    pub total: usize,
}
impl Page {
    pub fn json(&self) -> J {
        obj! {"rows": self.rows.iter().map(Row::json).collect::<Vec<_>>(), "total": self.total}
    }
}
/// a full list (the core's order) -> top rows + distinct keys; event_name without ""
fn page(dim: &str, rows: &[Row], limit: usize, search: &str) -> Page {
    let s = search.to_lowercase();
    let hit: Vec<&Row> = rows.iter().filter(|r| (dim != "event_name" || !r.key.is_empty()) && (s.is_empty() || r.key.to_lowercase().contains(&s))).collect();
    Page { total: hit.len(), rows: hit.into_iter().take(limit).cloned().collect() }
}
pub fn order_of(d: &str) -> &'static str {
    if d == "event_name" {
        "events"
    } else {
        "visitors"
    }
}

pub fn core_filters(fs: &[Filter]) -> Vec<J> {
    fs.iter().map(|f| obj! {"dim": &f.dim, "op": "eq", "values": vec![&f.value]}).collect()
}
/// one core query
pub fn query(site: &str, tz: &str, filters: &[J], from: i64, to: i64, group: Option<(&str, &str)>) -> J {
    let q = obj! {"site": site, "tz": tz, "filters": filters.to_vec(), "from": from, "to": to};
    match group {
        Some((g, order)) => q.with("group_by", g).with("order_by", order).with("limit", 0),
        None => q,
    }
}

pub struct Plan {
    pub r: Ranges,
    pub queries: Vec<J>,
    /// channel lists: a second pass over the referrers of hits without utm_medium, only when the range has a medium
    base: (String, String, Vec<J>),
}
impl Plan {
    pub fn second(&self, medium_rows: &[Row]) -> Option<J> {
        let (site, tz, fs) = &self.base;
        medium_rows.iter().any(|x| !x.key.is_empty()).then(|| {
            let mut fs = fs.clone();
            fs.push(obj! {"dim": "utm_medium", "op": "eq", "values": vec![""]});
            query(site, tz, &fs, self.r.from_us, self.r.to_us, Some(("ref_host", "visitors")))
        })
    }
}

const REF_AT: usize = 4 + 3; // DIMS[3] = ref_host, after the four series queries
const HOST_AT: usize = 4 + DIMS.len();
pub const MEDIUM_AT: usize = HOST_AT + 1;

pub fn plan_overview(site: &str, tz: &str, now: i64, q: &Q, first_day: Option<&str>) -> Plan {
    let r = ranges(q, tz, now, first_day);
    let fs = core_filters(&q.filters);
    let g = if r.gran == "hour" { "time:hour" } else { "time:day" };
    let time = |from, to| {
        let mut x = query(site, tz, &fs, from, to, None);
        x.set("group_by", g);
        x
    };
    let mut queries = vec![
        query(site, tz, &fs, r.from_us, r.to_us, None),
        time(r.from_us, r.to_us),
        query(site, tz, &fs, r.prev_from_us, r.prev_clip_us, None),
        time(r.prev_from_us, r.from_us),
    ];
    for d in DIMS.iter().chain(&["host", "utm_medium"]) {
        queries.push(query(site, tz, &fs, r.from_us, r.to_us, Some((d, order_of(d)))));
    }
    Plan { r, queries, base: (site.into(), tz.into(), fs) }
}

pub struct Overview {
    pub r: Ranges,
    pub totals: M,
    pub prev: M,
    pub series: Vec<(String, M)>,
    pub prev_series: Vec<(String, M)>,
    pub lists: Vec<(&'static str, Page)>,
}
impl Overview {
    /// the fields the overview answer adds to its head
    pub fn json(&self, mut head: J) -> J {
        let ser = |s: &[(String, M)]| J::Arr(s.iter().map(|(t, m)| {
            let J::Obj(mut o) = m.json() else { unreachable!() };
            o.insert(0, ("t".into(), J::from(t)));
            J::Obj(o)
        }).collect());
        head.set("range", self.r.json());
        head.set("totals", self.totals.json());
        head.set("prev", self.prev.json());
        head.set("series", ser(&self.series));
        head.set("prevSeries", ser(&self.prev_series));
        head.set("lists", J::Obj(self.lists.iter().map(|(d, p)| (d.to_string(), p.json())).collect()));
        head
    }
}
pub fn overview(p: &Plan, rows: &[Vec<Row>], extra: Option<Vec<Row>>) -> Overview {
    let mut lists: Vec<(&'static str, Page)> = DIMS.iter().enumerate().map(|(i, d)| (*d, page(d, &rows[4 + i], TOP, ""))).collect();
    lists.push(("host", page("host", &rows[HOST_AT], TOP, "")));
    let ch = channels::rows(&first(&rows[0]), extra.as_ref().unwrap_or(&rows[REF_AT]), &rows[MEDIUM_AT]).0;
    lists.push(("channel", page("channel", &ch, TOP, "")));
    let offs = bucket_offsets(&p.r.from, p.r.days, p.r.gran);
    Overview {
        totals: first(&rows[0]),
        prev: first(&rows[2]),
        series: series(&p.r.from, &offs, p.r.gran, &rows[1]),
        prev_series: series(&p.r.prev_from, &offs, p.r.gran, &rows[3]),
        lists,
        r: p.r.clone(),
    }
}

/// the URL in a link event's props ({"url": ...}); other shapes are shown raw
fn url_of(props: &str) -> String {
    J::parse(props.as_bytes()).ok().and_then(|p| p.get("url").and_then(J::str).map(String::from)).unwrap_or_else(|| props.to_string())
}

pub fn plan_list(site: &str, tz: &str, now: i64, x: &ListReq, first_day: Option<&str>) -> Plan {
    let r = ranges(&x.q, tz, now, first_day);
    let fs = core_filters(&x.q.filters);
    let one = |d: &str| query(site, tz, &fs, r.from_us, r.to_us, Some((d, order_of(d))));
    let queries = if let Some((_, name)) = LINK_DIMS.iter().find(|l| l.0 == x.dim) {
        let mut f2 = fs.clone();
        f2.push(obj! {"dim": "event_name", "op": "eq", "values": vec![*name]});
        vec![query(site, tz, &f2, r.from_us, r.to_us, Some(("props", "events")))]
    } else if x.dim == "channel" {
        vec![query(site, tz, &fs, r.from_us, r.to_us, None), one("ref_host"), one("utm_medium")]
    } else {
        vec![one(&x.dim)]
    };
    Plan { r, queries, base: (site.into(), tz.into(), fs) }
}
pub fn list(x: &ListReq, rows: &[Vec<Row>], extra: Option<Vec<Row>>) -> Page {
    if is_link(&x.dim) {
        // one row per URL (props with other keys or another order would be separate rows of one URL)
        let mut all: Vec<Row> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for r in &rows[0] {
            let key = url_of(&r.key);
            match at.get(&key) {
                Some(&i) => {
                    all[i].m.events += r.m.events;
                    all[i].m.visitors = all[i].m.visitors.max(r.m.visitors);
                }
                None => {
                    at.insert(key.clone(), all.len());
                    all.push(Row { key, m: r.m, ..Row::default() });
                }
            }
        }
        all.retain(|r| !r.key.is_empty());
        all.sort_by(|a, b| b.m.events.cmp(&a.m.events).then_with(|| cmp16(&a.key, &b.key)));
        return page(&x.dim, &all, x.limit, &x.search);
    }
    if x.dim != "channel" {
        return page(&x.dim, &rows[0], x.limit, &x.search);
    }
    let (all, parts) = channels::rows(&first(&rows[0]), extra.as_ref().unwrap_or(&rows[1]), &rows[2]);
    let rs = match &x.channel {
        Some(c) => parts.into_iter().find(|p| p.0 == c).map(|p| p.1).unwrap_or_default(),
        None => all,
    };
    page("channel", &rs, x.limit, &x.search)
}

pub fn config(site: &str, tz: &str, now: i64) -> J {
    obj! {"site": site, "tz": tz, "today": local_date(now, tz)}
}
/// one etag for a whole answer
pub fn combined_etag(etags: &[String]) -> String {
    hash64(&format!("{V1_VERSION};{}", etags.join(";")))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn periods() {
        let q = |s: &str| read_query(&J::parse(s.as_bytes()).unwrap());
        let now = 1_774_800_000_000_000; // 2026-03-29T16:00Z
        let r = ranges(&q(r#"{"period":"7d"}"#).unwrap(), "Europe/Berlin", now, None);
        assert_eq!((&r.from[..], &r.to[..], &r.prev_from[..], r.partial, r.gran), ("2026-03-23", "2026-03-29", "2026-03-16", true, "day"));
        assert_eq!(bucket_offsets("2026-03-25", 14, "week"), vec![(0, 5), (5, 12), (12, 14)]);
        assert!(q(r#"{"from":"2026-01-01","to":"2026-03-01","granularity":"hour"}"#).unwrap_err().contains("at least day for 60"));
        assert!(q(r#"{"filters":[{"dim":"path","value":"/"},{"dim":"path","value":"/"}]}"#).is_err());
        assert!(q(r#"{"period":"8d"}"#).is_err() && q("[]").is_err());
    }
}
