//! The raw event and its encoding. Byte-compatible with go-columnar-v3's log record (store/event.go:
//! appendEvent with kind 1 and an LSN), so the Go oracle can decode the very bytes the Worker stored.
use crate::enc;
use crate::{Error, Result};
use alloc::vec::Vec;

pub const TYPE_PAGEVIEW: u8 = 0;
pub const TYPE_CUSTOM: u8 = 1;

pub const DIM_NAMES: [&str; 18] = [
    "path", "host", "ref_host", "ref_path", "country", "city", "os", "os_version", "browser", "browser_version", "device",
    "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "event_name", "props",
];
pub const NDIMS: usize = DIM_NAMES.len();

pub mod dim {
    pub const PATH: usize = 0;
    pub const HOST: usize = 1;
    pub const REF_HOST: usize = 2;
    pub const REF_PATH: usize = 3;
    pub const COUNTRY: usize = 4;
    pub const CITY: usize = 5;
    pub const OS: usize = 6;
    pub const OS_VERSION: usize = 7;
    pub const BROWSER: usize = 8;
    pub const BROWSER_VERSION: usize = 9;
    pub const DEVICE: usize = 10;
    pub const UTM_MEDIUM: usize = 11;
    pub const UTM_SOURCE: usize = 12;
    pub const UTM_CAMPAIGN: usize = 13;
    pub const UTM_CONTENT: usize = 14;
    pub const UTM_TERM: usize = 15;
    pub const EVENT_NAME: usize = 16;
    pub const PROPS: usize = 17;
}

pub fn dim_index(name: &[u8]) -> Option<usize> {
    DIM_NAMES.iter().position(|n| n.as_bytes() == name)
}

pub const DAY_US: i64 = 86_400_000_000;
pub const GAP_US: i64 = 1_800_000_000; // session inactivity timeout, 30 minutes
pub const MIN_TS: i64 = 946684800000000; // 2000-01-01
pub const MAX_TS: i64 = 4102444800000000; // 2100-01-01
pub const MAX_STR: usize = 1 << 16;

#[derive(Clone, Copy, Debug)]
pub struct Event<'a> {
    pub typ: u8,
    pub site: &'a [u8],
    pub ts: i64,
    pub user: [u8; 16],
    pub strs: [&'a [u8]; NDIMS],
}

impl Default for Event<'_> {
    fn default() -> Self {
        Event { typ: TYPE_PAGEVIEW, site: b"", ts: 0, user: [0; 16], strs: [b""; NDIMS] }
    }
}

pub fn day_of(ts: i64) -> i64 {
    ts.div_euclid(DAY_US)
}

pub fn validate(e: &Event) -> bool {
    if e.site.is_empty() || e.site.len() > 255 || core::str::from_utf8(e.site).is_err() {
        return false;
    }
    if e.ts < MIN_TS || e.ts >= MAX_TS || e.typ > TYPE_CUSTOM {
        return false;
    }
    e.strs.iter().all(|s| s.len() <= MAX_STR && core::str::from_utf8(s).is_ok() && !s.contains(&0))
}

pub fn encode(b: &mut Vec<u8>, e: &Event) {
    b.push(1); // kindEvent
    enc::put_uvarint(b, 1); // LSN: the raw log's row id is the real position; v3 needs a nonzero one
    enc::put_str(b, e.site);
    b.push(e.typ);
    enc::put_varint(b, e.ts);
    b.extend_from_slice(&e.user);
    b.push(0); // no stable id: a cookieless tracker has none
    let mut n = NDIMS;
    while n > 0 && e.strs[n - 1].is_empty() {
        n -= 1;
    }
    enc::put_uvarint(b, n as u64);
    for s in &e.strs[..n] {
        enc::put_str(b, s);
    }
}

/// Decodes one record; strings are views into b.
pub fn decode(b: &[u8]) -> Result<Event<'_>> {
    let mut e = Event::default();
    if b.len() < 2 || b[0] != 1 {
        return Err(Error::BadEncoding);
    }
    let mut p = 1;
    enc::uvarint(b, &mut p)?;
    e.site = enc::str(b, &mut p)?;
    e.typ = *b.get(p).ok_or(Error::BadEncoding)?;
    p += 1;
    e.ts = enc::varint(b, &mut p)?;
    if b.len() - p < 17 {
        return Err(Error::BadEncoding);
    }
    e.user.copy_from_slice(&b[p..p + 16]);
    let has = b[p + 16];
    p += 17;
    if has > 1 {
        return Err(Error::BadEncoding);
    }
    if has == 1 {
        if b.len() - p < 16 {
            return Err(Error::BadEncoding);
        }
        p += 16; // a stable id (v3 records may carry one) is ignored
    }
    let n = enc::uvarint(b, &mut p)?;
    if n > 1024 {
        return Err(Error::BadEncoding);
    }
    for i in 0..n as usize {
        let s = enc::str(b, &mut p)?;
        if i < NDIMS {
            e.strs[i] = s;
        }
    }
    if p != b.len() || !validate(&e) {
        return Err(Error::BadEncoding);
    }
    Ok(e)
}

/// Events travel between host and core as u32-LE length-prefixed records.
pub fn decode_framed<'a>(b: &'a [u8], out: &mut Vec<Event<'a>>) -> Result<()> {
    let mut p = 0;
    while p < b.len() {
        if b.len() - p < 4 {
            return Err(Error::BadEncoding);
        }
        let n = u32::from_le_bytes(b[p..p + 4].try_into().unwrap()) as usize;
        p += 4;
        if n > b.len() - p {
            return Err(Error::BadEncoding);
        }
        out.push(decode(&b[p..p + n])?);
        p += n;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let mut e = Event { site: b"s", ts: 1741000000000000, typ: 1, ..Default::default() };
        e.strs[0] = b"/x";
        e.strs[16] = b"click";
        let mut b = Vec::new();
        encode(&mut b, &e);
        let d = decode(&b).unwrap();
        assert_eq!(d.strs[0], b"/x");
        assert_eq!(d.strs[16], b"click");
        assert_eq!(d.ts, e.ts);
    }
}
