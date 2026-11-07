//! Events and log records (Go: event.go). Encodings are byte-identical to Go's.

use crate::error::{Error, Result};
use crate::varint::{put_str, put_uvarint, put_varint, uvarint, varint, Reader};
use serde::{Deserialize, Serialize};

pub const TYPE_PAGEVIEW: u8 = 0;
pub const TYPE_CUSTOM: u8 = 1;

pub const DIM_PATH: usize = 0;
pub const DIM_HOST: usize = 1;
pub const DIM_REF_HOST: usize = 2;
pub const DIM_REF_PATH: usize = 3;
pub const DIM_COUNTRY: usize = 4;
pub const DIM_CITY: usize = 5;
pub const DIM_OS: usize = 6;
pub const DIM_OS_VERSION: usize = 7;
pub const DIM_BROWSER: usize = 8;
pub const DIM_BROWSER_VERSION: usize = 9;
pub const DIM_DEVICE: usize = 10;
pub const DIM_UTM_MEDIUM: usize = 11;
pub const DIM_UTM_SOURCE: usize = 12;
pub const DIM_UTM_CAMPAIGN: usize = 13;
pub const DIM_UTM_CONTENT: usize = 14;
pub const DIM_UTM_TERM: usize = 15;
pub const DIM_EVENT_NAME: usize = 16;
pub const DIM_PROPS: usize = 17;
pub const NUM_DIMS: usize = 18;

pub const DIM_NAMES: [&str; NUM_DIMS] = [
    "path", "host", "ref_host", "ref_path", "country", "city", "os", "os_version", "browser", "browser_version", "device",
    "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "event_name", "props",
];

pub type Uuid = [u8; 16];
pub const ZERO_UUID: Uuid = [0; 16];

/// One raw event. TS is microseconds since the epoch, UTC. JSON names follow Go's struct.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    #[serde(rename = "Type")]
    pub typ: u8,
    #[serde(rename = "Site")]
    pub site: String,
    #[serde(rename = "TS")]
    pub ts: i64,
    #[serde(rename = "User")]
    pub user: Uuid,
    #[serde(rename = "Stable")]
    pub stable: Uuid,
    #[serde(rename = "Strs")]
    pub strs: [String; NUM_DIMS],
}

pub const MAX_STR: usize = 1 << 16;
pub const MIN_TS: i64 = 946684800000000;
pub const MAX_TS: i64 = 4102444800000000;
pub const DAY_US: i64 = 86400_000_000;
pub const GAP_US: i64 = 1800_000_000;
pub const MAX_FRAME: u32 = 1 << 22;

impl Event {
    pub fn validate(&self) -> Result<()> {
        if self.site.is_empty() || self.site.len() > 255 {
            return Err(Error::InvalidEvent(format!("bad site {:?}", self.site)));
        }
        if self.ts < MIN_TS || self.ts >= MAX_TS {
            return Err(Error::InvalidEvent(format!("ts {} out of range", self.ts)));
        }
        if self.typ > TYPE_CUSTOM {
            return Err(Error::InvalidEvent(format!("type {}", self.typ)));
        }
        for (i, s) in self.strs.iter().enumerate() {
            if s.len() > MAX_STR {
                return Err(Error::InvalidEvent(format!("dimension {} is too long or not UTF-8", DIM_NAMES[i])));
            }
            if s.as_bytes().contains(&0) {
                return Err(Error::InvalidEvent(format!("dimension {} contains NUL", DIM_NAMES[i])));
            }
        }
        Ok(())
    }
}

pub const KIND_EVENT: u8 = 1;
pub const KIND_TOMB: u8 = 2;
pub const KIND_SEAL: u8 = 3;
pub const KIND_MARK: u8 = 4;

/// Drops events with a lower LSN whose site matches (empty = all) and whose TS is below Before.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tombstone {
    pub lsn: u64,
    pub site: String,
    pub before: i64,
}

impl Tombstone {
    #[inline]
    pub fn covers(&self, site: &str, ts: i64) -> bool {
        (self.site.is_empty() || self.site == site) && ts < self.before
    }
}

pub const WHOLE_SITE: i64 = i64::MAX;

#[derive(Clone, Debug, Default)]
pub struct Record {
    pub kind: u8,
    pub lsn: u64,
    pub ev: Event,
    pub tomb: Tombstone,
    pub durable: u64,
}

pub fn append_event(b: &mut Vec<u8>, lsn: u64, e: &Event) {
    b.push(KIND_EVENT);
    put_uvarint(b, lsn);
    put_str(b, e.site.as_bytes());
    b.push(e.typ);
    put_varint(b, e.ts);
    b.extend_from_slice(&e.user);
    if e.stable == ZERO_UUID {
        b.push(0);
    } else {
        b.push(1);
        b.extend_from_slice(&e.stable);
    }
    let mut n = NUM_DIMS;
    while n > 0 && e.strs[n - 1].is_empty() {
        n -= 1;
    }
    put_uvarint(b, n as u64);
    for s in &e.strs[..n] {
        put_str(b, s.as_bytes());
    }
}

pub fn append_tomb(b: &mut Vec<u8>, lsn: u64, t: &Tombstone) {
    b.push(KIND_TOMB);
    put_uvarint(b, lsn);
    put_str(b, t.site.as_bytes());
    put_varint(b, t.before);
}

pub fn append_seal(b: &mut Vec<u8>, lsn: u64) {
    b.push(KIND_SEAL);
    put_uvarint(b, lsn);
}

pub fn append_mark(b: &mut Vec<u8>, lsn: u64, durable: u64) {
    b.push(KIND_MARK);
    put_uvarint(b, lsn);
    put_uvarint(b, durable);
}

fn err_decode() -> Error {
    Error::msg("malformed record")
}

fn utf8(b: &[u8]) -> Result<String> {
    std::str::from_utf8(b).map(|s| s.to_string()).map_err(|_| err_decode())
}

/// Parses a frame payload. Never panics on arbitrary input.
pub fn decode_record(b: &[u8]) -> Result<Record> {
    let mut r = Record::default();
    if b.len() < 2 {
        return Err(err_decode());
    }
    r.kind = b[0];
    let mut rd = Reader::new(&b[1..]);
    r.lsn = rd.uv().ok_or_else(err_decode)?;
    let lsn = r.lsn;
    match r.kind {
        KIND_SEAL => {
            if !rd.b.is_empty() {
                return Err(err_decode());
            }
        }
        KIND_MARK => {
            let (v, k) = uvarint(rd.b);
            if k <= 0 || k as usize != rd.b.len() || v >= lsn {
                return Err(err_decode());
            }
            r.durable = v;
        }
        KIND_TOMB => {
            let site = rd.str().ok_or_else(err_decode)?;
            // Go keeps the bytes as they are; a tombstone's site is only compared.
            r.tomb.site = utf8(site)?;
            let (v, k) = varint(rd.b);
            if k <= 0 || k as usize != rd.b.len() {
                return Err(err_decode());
            }
            r.tomb.before = v;
            r.tomb.lsn = lsn;
        }
        KIND_EVENT => {
            let e = &mut r.ev;
            let site = rd.str().ok_or_else(err_decode)?;
            let b = rd.b;
            if b.is_empty() {
                return Err(err_decode());
            }
            e.typ = b[0];
            let (v, k) = varint(&b[1..]);
            if k <= 0 {
                return Err(err_decode());
            }
            e.ts = v;
            let b = &b[1 + k as usize..];
            if b.len() < 17 {
                return Err(err_decode());
            }
            e.user.copy_from_slice(&b[..16]);
            let has = b[16];
            let mut b = &b[17..];
            if has > 1 {
                return Err(err_decode());
            }
            if has == 1 {
                if b.len() < 16 {
                    return Err(err_decode());
                }
                e.stable.copy_from_slice(&b[..16]);
                b = &b[16..];
            }
            let mut rd = Reader::new(b);
            let n = rd.uv().ok_or_else(err_decode)?;
            if n > 1024 {
                return Err(err_decode());
            }
            for i in 0..n as usize {
                let s = rd.str().ok_or_else(err_decode)?;
                if i < NUM_DIMS {
                    e.strs[i] = utf8(s)?;
                }
            }
            if !rd.b.is_empty() {
                return Err(err_decode());
            }
            e.site = utf8(site)?;
            if e.validate().is_err() {
                return Err(err_decode());
            }
        }
        _ => return Err(err_decode()),
    }
    Ok(r)
}

#[inline]
pub fn floor_div(a: i64, b: i64) -> i64 {
    let q = a / b;
    if a % b != 0 && ((a < 0) != (b < 0)) {
        q - 1
    } else {
        q
    }
}

/// The UTC day number of a timestamp.
#[inline]
pub fn day_of(ts: i64) -> i64 {
    floor_div(ts, DAY_US)
}

/// One event in the log's encoding, for piping events between processes (Go: EncodeEvent).
pub fn encode_event(b: &mut Vec<u8>, e: &Event) {
    append_event(b, 1, e)
}

pub fn decode_event(p: &[u8]) -> Result<Event> {
    let r = decode_record(p)?;
    if r.kind != KIND_EVENT {
        return Err(err_decode());
    }
    Ok(r.ev)
}
