//! Calendar dates and time zones. The rules are compiled in; a target may add the machine's own through jiff's feature
//! `tzdb-zoneinfo`. hbcore gets them as spans of constant offset.
use crate::js::J;
use crate::obj;
use jiff::{tz::TimeZone, Timestamp};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

pub const DAY_US: i64 = 86_400_000_000;
const DAY_MS: i64 = 86_400_000;

/// days since 1970-01-01 -> (year, month, day)
pub fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64, m, doy - (153 * mp + 2) / 5 + 1)
}
/// (year, month, day) -> days since 1970-01-01; the month may be outside 1..12
pub fn days_of(y: i64, m: i64, d: i64) -> i64 {
    let (y, m) = (y + (m - 1).div_euclid(12), (m - 1).rem_euclid(12) + 1);
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}
pub fn iso_day(days: i64) -> String {
    let (y, m, d) = civil(days);
    format!("{y:04}-{m:02}-{d:02}")
}
/// "YYYY-MM" of a UTC day
pub fn month_of(days: i64) -> String {
    iso_day(days)[..7].to_string()
}
/// new Date(ms).toISOString()
pub fn iso_ms(ms: i64) -> String {
    let t = ms.rem_euclid(DAY_MS);
    format!("{}T{:02}:{:02}:{:02}.{:03}Z", iso_day(ms.div_euclid(DAY_MS)), t / 3_600_000, t / 60_000 % 60, t / 1000 % 60, t % 1000)
}
fn ymd(s: &str) -> Option<(i64, i64, i64)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return None;
    }
    Some((s[..4].parse().ok()?, s[5..7].parse().ok()?, s[8..].parse().ok()?))
}
/// a real calendar date "YYYY-MM-DD" from 2000 to 2099
pub fn is_date(s: &str) -> bool {
    ymd(s).is_some_and(|(y, _, _)| (2000..2100).contains(&y)) && is_day(s)
}
/// one from the year 100 on (JavaScript takes smaller ones for 19xx)
pub fn is_day(s: &str) -> bool {
    ymd(s).is_some_and(|(y, m, d)| y >= 100 && (1..=12).contains(&m) && civil(days_of(y, m, d)) == (y, m, d))
}
/// the day number of a date (checked by is_date before)
pub fn day_num(s: &str) -> i64 {
    ymd(s).map_or(0, |(y, m, d)| days_of(y, m, d))
}
pub fn day_diff(a: &str, b: &str) -> i64 {
    day_num(b) - day_num(a)
}
pub fn add_days(d: &str, n: i64) -> String {
    iso_day(day_num(d) + n)
}
/// the first day of the month n months after the month of d
pub fn month_start(d: &str, n: i64) -> String {
    let (y, m, _) = ymd(d).unwrap_or((1970, 1, 1));
    iso_day(days_of(y, m + n, 1))
}
/// 0 = Sunday
pub fn weekday(d: &str) -> i64 {
    (day_num(d) + 4).rem_euclid(7)
}

// ---------------------------------------------------------------------------------------------- zones

fn zone(tz: &str) -> Option<TimeZone> {
    static ZONES: OnceLock<Mutex<HashMap<String, Option<TimeZone>>>> = OnceLock::new();
    let mut z = ZONES.get_or_init(Default::default).lock().unwrap();
    if let Some(t) = z.get(tz) {
        return t.clone();
    }
    // "+04:00" too: the TypeScript product takes it
    let fixed = || {
        let b = tz.as_bytes();
        let d: String = tz.chars().skip(1).filter(|c| *c != ':').collect();
        if !matches!(b.first(), Some(b'+' | b'-')) || !matches!(d.len(), 2 | 4) || !d.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let (h, m): (i32, i32) = (d[..2].parse().ok()?, d.get(2..4).map_or(Some(0), |x| x.parse().ok())?);
        let s = h * 3600 + m * 60;
        (h < 24 && m < 60).then(|| jiff::tz::Offset::from_seconds(if b[0] == b'-' { -s } else { s }).ok().map(TimeZone::fixed))?
    };
    let t = fixed().or_else(|| TimeZone::get(tz).ok().filter(|_| !tz.is_empty() && !tz.eq_ignore_ascii_case("local")));
    if z.len() > 1000 {
        z.clear();
    }
    z.insert(tz.to_string(), t.clone());
    t
}
pub fn valid_tz(tz: &str) -> bool {
    zone(tz).is_some()
}
fn at(us: i64) -> Timestamp {
    Timestamp::from_microsecond(us).unwrap_or(if us < 0 { Timestamp::MIN } else { Timestamp::MAX })
}
/// UTC offset of tz at an instant, in µs
pub fn offset_us(tz: &str, us: i64) -> i64 {
    zone(tz).map_or(0, |z| z.to_offset(at(us)).seconds() as i64 * 1_000_000)
}
/// spans of constant offset over [from, to): (end, offset), both µs
pub fn spans(tz: &str, from: i64, to: i64) -> Vec<(i64, i64)> {
    let Some(z) = zone(tz) else { return vec![(to, 0)] };
    let (mut out, mut off) = (Vec::new(), offset_us(tz, from));
    for t in z.following(at(from)) {
        let (us, o) = (t.timestamp().as_microsecond(), t.offset().seconds() as i64 * 1_000_000);
        if us >= to {
            break;
        }
        if o != off {
            out.push((us, off));
            off = o;
        }
    }
    out.push((to, off));
    out
}
pub fn spans_json(tz: &str, from: i64, to: i64) -> J {
    J::Arr(spans(tz, from, to).into_iter().map(|(end, off)| obj! {"end": end, "off": off}).collect())
}
/// the local date of an instant
pub fn local_date(us: i64, tz: &str) -> String {
    iso_day((us + offset_us(tz, us)).div_euclid(DAY_US))
}
/// the instant (µs) a local date starts
pub fn local_midnight(day: &str, tz: &str) -> i64 {
    let base = day_num(day) * DAY_US;
    base - offset_us(tz, base - offset_us(tz, base))
}
/// local ISO time with offset, minute precision: 2026-11-13T14:05+04:00
pub fn local_iso(us: i64, tz: &str) -> String {
    let off = offset_us(tz, us);
    let a = off.abs() / 60_000_000;
    format!("{}{}{:02}:{:02}", &iso_ms((us + off).div_euclid(1000))[..16], if off < 0 { "-" } else { "+" }, a / 60, a % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates_and_zones() {
        for d in (-800_000..800_000).step_by(37) {
            let (y, m, dd) = civil(d);
            assert_eq!(days_of(y, m, dd), d);
        }
        assert!(is_date("2028-02-29") && !is_date("2026-02-29") && !is_date("1999-12-31") && !is_date("2026-13-01"));
        assert_eq!(month_start("2026-03-15", -11), "2025-04-01");
        assert_eq!(weekday("2026-12-23"), 3);
        assert_eq!(iso_ms(1_798_000_000_123), "2026-12-23T04:26:40.123Z");
        // Berlin, the night of 29 March 2026: the day is 23 hours long
        let (a, b) = (local_midnight("2026-03-29", "Europe/Berlin"), local_midnight("2026-03-30", "Europe/Berlin"));
        assert_eq!(b - a, 23 * 3_600_000_000);
        assert_eq!(spans("Europe/Berlin", a, b), vec![(a + 2 * 3_600_000_000, 3_600_000_000), (b, 7_200_000_000)]);
        assert_eq!(local_iso(a, "Europe/Berlin"), "2026-03-29T00:00+01:00");
        assert!(valid_tz("Asia/Tbilisi") && valid_tz("+04:00") && !valid_tz("Mars/Base") && !valid_tz(""));
        assert_eq!(offset_us("-03:30", 0), -12_600_000_000);
    }
}
