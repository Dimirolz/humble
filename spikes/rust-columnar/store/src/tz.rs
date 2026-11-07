//! Time zones and civil time, matching Go's time package where the engine relies on it:
//! LoadLocation (system zoneinfo first, then the tzdata Go embeds), offsets at an instant,
//! zone spans, time.Date normalization and the bucket key format.

use crate::error::{Error, Result};
use crate::event::{floor_div, DAY_US};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use tz::TimeZone;

pub struct Loc {
    pub name: String,
    tz: Option<TimeZone>, // None: UTC
}

/// Go's lib/time/zoneinfo.zip, the same data `import _ "time/tzdata"` embeds in the Go binary.
static ZONEINFO_ZIP: &[u8] = include_bytes!("zoneinfo.zip");

fn zip_lookup(name: &str) -> Option<&'static [u8]> {
    // Stored (uncompressed) entries, as Go writes them: walk the central directory.
    let z = ZONEINFO_ZIP;
    let le16 = |o: usize| u16::from_le_bytes([z[o], z[o + 1]]) as usize;
    let le32 = |o: usize| u32::from_le_bytes(z[o..o + 4].try_into().unwrap()) as usize;
    let eocd = (0..=z.len() - 22).rev().find(|&i| le32(i) == 0x06054b50)?;
    let n = le16(eocd + 10);
    let mut off = le32(eocd + 16);
    for _ in 0..n {
        if le32(off) != 0x02014b50 {
            return None;
        }
        let meth = le16(off + 10);
        let size = le32(off + 24);
        let usize_ = le32(off + 20);
        let nl = le16(off + 28);
        let xl = le16(off + 30);
        let cl = le16(off + 32);
        let lho = le32(off + 42);
        let fname = &z[off + 46..off + 46 + nl];
        if fname == name.as_bytes() {
            if meth != 0 || size != usize_ {
                return None;
            }
            let d = lho + 30 + le16(lho + 26) + le16(lho + 28);
            return Some(&z[d..d + size]);
        }
        off += 46 + nl + xl + cl;
    }
    None
}

static CACHE: OnceLock<Mutex<HashMap<String, Arc<Loc>>>> = OnceLock::new();

pub fn utc() -> Arc<Loc> {
    static U: OnceLock<Arc<Loc>> = OnceLock::new();
    U.get_or_init(|| Arc::new(Loc { name: "UTC".into(), tz: None })).clone()
}

/// Go's time.LoadLocation.
pub fn load(name: &str) -> Result<Arc<Loc>> {
    if name.is_empty() || name == "UTC" {
        return Ok(utc());
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Some(l) = cache.lock().get(name) {
        return Ok(l.clone());
    }
    let bad = name.split('/').any(|p| p == "..") || name.starts_with('/') || name.starts_with('\\');
    if bad {
        return Err(Error::msg("time: invalid location name"));
    }
    let mut data: Option<Vec<u8>> = None;
    if let Ok(z) = std::env::var("ZONEINFO") {
        if !z.is_empty() {
            data = std::fs::read(format!("{z}/{name}")).ok();
        }
    }
    if data.is_none() && name != "Local" {
        for d in ["/usr/share/zoneinfo/", "/usr/share/lib/zoneinfo/", "/usr/lib/locale/TZ/", "/etc/zoneinfo/"] {
            if let Ok(b) = std::fs::read(format!("{d}{name}")) {
                data = Some(b);
                break;
            }
        }
        if data.is_none() {
            data = zip_lookup(name).map(|b| b.to_vec());
        }
    }
    let Some(data) = data else {
        return Err(Error::msg(format!("unknown time zone {name}")));
    };
    let tz = TimeZone::from_tz_data(&data).map_err(|e| Error::msg(format!("time: {name}: {e}")))?;
    let l = Arc::new(Loc { name: name.to_string(), tz: Some(tz) });
    cache.lock().insert(name.to_string(), l.clone());
    Ok(l)
}

impl Loc {
    pub fn is_utc(&self) -> bool {
        self.tz.is_none()
    }

    /// The offset in seconds at a Unix second.
    pub fn offset_secs(&self, unix: i64) -> i64 {
        match &self.tz {
            None => 0,
            Some(tz) => tz.find_local_time_type(unix).map(|t| t.ut_offset() as i64).unwrap_or(0),
        }
    }

    /// The offset in microseconds at an instant in microseconds.
    pub fn offset_us(&self, ts: i64) -> i64 {
        self.offset_secs(floor_div(ts, 1_000_000)) * 1_000_000
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ZoneSpan {
    pub end: i64,
    pub off: i64,
}

/// The stretches of [from, to) with a constant offset. Go cuts at every zone transition, also those
/// that keep the offset; the engine only reads offsets and bounds, so merged spans are equivalent.
pub fn zone_spans(loc: &Loc, from: i64, to: i64) -> Vec<ZoneSpan> {
    let mut out = Vec::with_capacity(2);
    if loc.is_utc() {
        if from < to {
            out.push(ZoneSpan { end: to, off: 0 });
        }
        return out;
    }
    const STEP: i64 = 900; // seconds; no zone changes its offset twice within 15 minutes
    let mut t = from;
    while t < to {
        let s0 = floor_div(t, 1_000_000);
        let off = loc.offset_secs(s0);
        let last = floor_div(to - 1, 1_000_000);
        // Find the first second after s0 with another offset, if any before `last`.
        let mut lo = s0;
        let mut hi = None;
        let mut s = s0;
        while s < last {
            let n = (s + STEP).min(last);
            if loc.offset_secs(n) != off {
                hi = Some(n);
                break;
            }
            lo = n;
            s = n;
        }
        let e = match hi {
            None => to,
            Some(mut hi) => {
                // offset(lo) == off, offset(hi) != off: bisect to the first changed second.
                while hi - lo > 1 {
                    let m = lo + (hi - lo) / 2;
                    if loc.offset_secs(m) == off {
                        lo = m
                    } else {
                        hi = m
                    }
                }
                (hi * 1_000_000).min(to)
            }
        };
        out.push(ZoneSpan { end: e, off: off * 1_000_000 });
        t = e;
    }
    out
}

/// Days since 1970-01-01 of a proleptic Gregorian date; month and day may be out of range.
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    // Normalize the month first, as Go does.
    let m0 = m - 1;
    let y = y + floor_div(m0, 12);
    let m = m0 - floor_div(m0, 12) * 12 + 1;
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = floor_div(y2, 400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468 + (d - 1)
}

pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = floor_div(z, 146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Go's time.Date(y, m, d, 0, 0, 0, 0, loc).UnixMicro().
pub fn date_micros(loc: &Loc, y: i64, m: i64, d: i64) -> i64 {
    let mut unix = days_from_civil(y, m, d) * 86400;
    let off1 = loc.offset_secs(unix);
    if off1 != 0 {
        unix -= loc.offset_secs(unix - off1);
    }
    unix * 1_000_000
}

/// Go's time.UnixMicro(us).UTC().Format("2006-01-02T15:04").
pub fn format_minute(us: i64) -> String {
    let secs = floor_div(us, 1_000_000);
    let days = floor_div(secs, 86400);
    let sod = secs - days * 86400;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}", sod / 3600, sod % 3600 / 60)
}

/// Go's (time.Time).Clock()==0 check plus the civil date of an instant in loc.
pub fn local_civil(loc: &Loc, us: i64) -> ((i64, i64, i64), bool) {
    let local = us + loc.offset_us(us);
    let days = floor_div(local, DAY_US);
    (civil_from_days(days), local - days * DAY_US == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn civil_roundtrip() {
        for d in [-800000, -1, 0, 1, 10957, 20000, 50000] {
            let (y, m, dd) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, dd), d);
        }
        assert_eq!(days_from_civil(2025, 4, 0), days_from_civil(2025, 3, 31));
        assert_eq!(days_from_civil(2025, 13, 1), days_from_civil(2026, 1, 1));
        assert_eq!(format_minute(0), "1970-01-01T00:00");
    }
    #[test]
    fn zip_has_zones() {
        assert!(zip_lookup("Europe/Berlin").is_some());
        assert!(zip_lookup("Nope/Nope").is_none());
    }
    #[test]
    fn spans_dst() {
        let l = load("Europe/Berlin").unwrap();
        let day = days_from_civil(2025, 3, 30) * DAY_US;
        let sp = zone_spans(&l, day, day + DAY_US);
        assert_eq!(sp.len(), 2);
        assert_eq!(sp[0].end, day + 3600 * 1_000_000);
        assert_eq!(sp[0].off, 3600 * 1_000_000);
        assert_eq!(sp[1].off, 7200 * 1_000_000);
    }
}
