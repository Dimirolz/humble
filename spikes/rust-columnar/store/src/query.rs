//! Query model and compilation (Go: query.go).

use crate::error::{Error, Result};
use crate::event::{day_of, floor_div, DAY_US, DIM_NAMES};
use crate::tz::{self, Loc};
use crate::view::View;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Filter {
    pub dim: String,
    pub op: String,
    #[serde(default)]
    pub values: Option<Vec<String>>,
}

impl Filter {
    pub fn vals(&self) -> &[String] {
        self.values.as_deref().unwrap_or(&[])
    }
}

pub const M_PAGEVIEWS: i64 = 1;
pub const M_VISITORS: i64 = 2;
pub const M_SESSIONS: i64 = 4;
pub const M_EVENTS: i64 = 8;
pub const M_ALL: i64 = 15;

fn is_zero_i64(x: &i64) -> bool {
    *x == 0
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Query {
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub from: i64,
    #[serde(default)]
    pub to: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tz: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "null_vec")]
    pub filters: Vec<Filter>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub group_by: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub metrics: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub order_by: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub limit: i64,
}

pub fn null_vec<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> std::result::Result<Vec<T>, D::Error> {
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

/// One group. Raw sums are exact; ratios are derived.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "PascalCase")]
pub struct Row {
    pub key: String,
    pub bucket: i64,
    pub pageviews: i64,
    pub visitors: i64,
    pub sessions: i64,
    pub bounces: i64,
    #[serde(rename = "DurationUS")]
    pub duration_us: i64,
    pub events: i64,
}

pub fn dim_index(name: &str) -> Option<usize> {
    DIM_NAMES.iter().position(|&n| n == name)
}

pub fn match_value(op: &str, values: &[String], s: &[u8]) -> Result<bool> {
    if op != "in" && values.len() != 1 {
        return Err(Error::msg(format!("filter op {op:?} needs exactly one value")));
    }
    Ok(match op {
        "eq" => s == values[0].as_bytes(),
        "neq" => s != values[0].as_bytes(),
        "in" => values.iter().any(|v| v.as_bytes() == s),
        "contains" => contains(s, values[0].as_bytes()),
        "prefix" => s.starts_with(values[0].as_bytes()),
        _ => return Err(Error::msg(format!("unknown filter op {op:?}"))),
    })
}

pub fn contains(h: &[u8], n: &[u8]) -> bool {
    n.is_empty() || (n.len() <= h.len() && memchr_find(h, n))
}

fn memchr_find(h: &[u8], n: &[u8]) -> bool {
    let f = n[0];
    let last = h.len() - n.len();
    let mut i = 0;
    while i <= last {
        match h[i..=last].iter().position(|&c| c == f) {
            None => return false,
            Some(p) => {
                i += p;
                if &h[i..i + n.len()] == n {
                    return true;
                }
                i += 1;
            }
        }
    }
    false
}

pub fn valid_dim(d: &str) -> bool {
    dim_index(d).is_some() || d == "entry_page" || d == "exit_page" || d.starts_with("prop:")
}

pub const HOUR_US: i64 = 3_600_000_000;
pub const WEEK_US: i64 = 7 * DAY_US;

pub fn parse_time_group(g: &str) -> Option<i64> {
    match g {
        "time:hour" => Some(HOUR_US),
        "time:day" => Some(DAY_US),
        "time:week" => Some(WEEK_US),
        _ => None,
    }
}

/// Truncates local wall-clock microseconds to a bucket; weeks start on Monday (1969-12-29).
#[inline]
pub fn floor_local(local: i64, unit: i64) -> i64 {
    if unit == WEEK_US {
        const MON: i64 = -3 * DAY_US;
        return floor_div(local - MON, WEEK_US) * WEEK_US + MON;
    }
    floor_div(local, unit) * unit
}

pub fn local_bucket(ts: i64, loc: &Loc, unit: i64) -> i64 {
    floor_local(ts + loc.offset_us(ts), unit)
}

pub fn metric_of(r: &Row, name: &str) -> i64 {
    match name {
        "visitors" => r.visitors,
        "sessions" => r.sessions,
        "events" => r.events,
        _ => r.pageviews,
    }
}

pub struct Compiled {
    pub q: Query,
    pub metrics: i64,
    pub unit: i64,
    pub loc: Arc<Loc>,
    pub sessions: bool,
}

pub fn compile(q: Query) -> Result<Compiled> {
    let mut metrics = q.metrics;
    if metrics == 0 {
        metrics = M_ALL;
    }
    if q.site.is_empty() {
        return Err(Error::msg("query needs a site"));
    }
    if q.to < q.from {
        return Err(Error::msg("query range is inverted"));
    }
    let mut sessions = false;
    for f in &q.filters {
        if !valid_dim(&f.dim) {
            return Err(Error::msg(format!("unknown dimension {:?}", f.dim)));
        }
        match_value(&f.op, f.vals(), b"")?;
        if f.dim == "entry_page" || f.dim == "exit_page" {
            sessions = true;
        }
    }
    let mut unit = 0;
    if let Some(u) = parse_time_group(&q.group_by) {
        unit = u;
    } else if !q.group_by.is_empty() && !valid_dim(&q.group_by) {
        return Err(Error::msg(format!("unknown group {:?}", q.group_by)));
    }
    if q.group_by.starts_with("time:") && unit == 0 {
        return Err(Error::msg(format!("unknown time bucket {:?}", q.group_by)));
    }
    if q.group_by == "entry_page" || q.group_by == "exit_page" || metrics & M_SESSIONS != 0 {
        sessions = true;
    }
    let loc = tz::load(&q.tz)?;
    Ok(Compiled { q, metrics, unit, loc, sessions })
}

pub fn views_in_range(views: &[View], from: i64, to: i64) -> Vec<View> {
    if to <= from {
        return vec![];
    }
    let (first, last) = (day_of(from), day_of(to - 1));
    views.iter().filter(|v| v.day() >= first && v.day() <= last).cloned().collect()
}

/// The comparison period: the same number of local calendar days before if both ends are local
/// midnights, else the same duration before.
pub fn previous_range(from: i64, to: i64, tzname: &str) -> Result<(i64, i64)> {
    let loc = tz::load(tzname)?;
    let ((y, m, d), ma) = tz::local_civil(&loc, from);
    let (_, mb) = tz::local_civil(&loc, to);
    if ma && mb {
        let days = round_div(to - from, DAY_US);
        return Ok((tz::date_micros(&loc, y, m, d - days), from));
    }
    Ok((from - (to - from), from))
}

/// Go's time.Duration.Round(m) / m for microseconds.
fn round_div(d: i64, m: i64) -> i64 {
    let r = d % m;
    if d < 0 {
        let r = -r;
        if r + r < m {
            return (d + r) / m;
        }
        return (d - (m - r)) / m;
    }
    if r + r < m {
        return (d - r) / m;
    }
    (d + (m - r)) / m
}
