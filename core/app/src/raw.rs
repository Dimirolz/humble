//! Every stored event as a file: the owner's NDJSON export and the per-day raw files (src/core/export.ts, raw.ts).
use crate::core::{self, op, Res, E};
use crate::js::{hex, J};
use crate::site::{Data, Seg, Site, View, Want, BATCH};
use crate::time::{add_days, iso_ms, local_midnight, spans, DAY_US};
use crate::{channels, obj};
use hbcore::event::{decode, dim, DIM_NAMES, GAP_US};
use std::collections::HashMap;

pub const FORMATS: [(&str, &str); 3] = [("parquet", "application/vnd.apache.parquet"), ("ndjson.gz", "application/gzip"), ("ndjson", "application/x-ndjson; charset=utf-8")];
const ROWS: usize = 100_000;

struct Ev {
    ts: i64,
    custom: bool,
    visitor: [u8; 16],
    strs: Vec<String>,
    session: String,
}

/// the events of a local day by time, sessions cut over the whole UTC days it touches
async fn events(site: &Site<'_>, v: &View, day: &str, tz: &str) -> Res<Vec<Ev>> {
    let (from, to) = (local_midnight(day, tz), local_midnight(&add_days(day, 1), tz));
    let days = utc_days(day, tz);
    let Data { rows, .. } = site.data(v, Want { days: Some(days), ..Want::default() }).await?;
    let mut all: Vec<Ev> = Vec::new();
    let mut add = |b: &[u8]| -> Res<()> {
        let e = decode(b).map_err(|_| E::Internal("a stored event cannot be read".into()))?;
        let strs = e.strs.iter().map(|s| String::from_utf8_lossy(s).into_owned()).collect();
        all.push(Ev { ts: e.ts, custom: e.typ != 0, visitor: e.user, strs, session: String::new() });
        Ok(())
    };
    let segs: Vec<&Seg> = rows.iter().flat_map(|r| &r.segs).filter(|g| !g.rollup_only).collect();
    let mut left = &segs[..];
    while !left.is_empty() {
        let mut size = 0;
        let n = left.iter().take_while(|g| {
            size += g.len as usize;
            size <= BATCH
        }).count().max(1);
        for s in site.segments(&left[..n]).await? {
            let b = core::call(op::EVENTS, &obj! {}, &[&s])?.1.remove(0);
            let mut p = 0;
            while p + 4 <= b.len() {
                let n = u32::from_le_bytes(b[p..p + 4].try_into().unwrap()) as usize;
                add(&b[p + 4..p + 4 + n])?;
                p += 4 + n;
            }
        }
        left = &left[n..];
    }
    for t in v.tail().iter().filter(|e| (days.0..days.1).contains(&e.day)) {
        add(t.data())?;
    }
    all.sort_by_key(|e| (e.visitor, e.ts));
    let mut start = 0;
    for i in 0..all.len() {
        if i == 0 || all[i - 1].visitor != all[i].visitor || all[i].ts - all[i - 1].ts > GAP_US {
            start = all[i].ts;
        }
        all[i].session = hex(&all[i].visitor[..8]) + &base36(start / 1_000_000);
    }
    all.retain(|e| (from..to).contains(&e.ts));
    all.sort_by_key(|e| (e.ts, e.visitor));
    Ok(all)
}
/// the UTC days a local day touches, [from, to)
pub fn utc_days(day: &str, tz: &str) -> (i64, i64) {
    (local_midnight(day, tz).div_euclid(DAY_US), (local_midnight(&add_days(day, 1), tz) - 1).div_euclid(DAY_US) + 1)
}
fn base36(mut n: i64) -> String {
    let mut s = Vec::new();
    while n > 0 || s.is_empty() {
        s.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}
fn kind(e: &Ev) -> &'static str {
    if e.custom { "event" } else { "pageview" }
}

/// GET /api/v1/export: one event per line
pub async fn export(site: &Site<'_>, v: &View, day: &str, tz: &str) -> Res<(String, usize)> {
    let evs = events(site, v, day, tz).await?;
    let mut s = String::new();
    for e in &evs {
        let mut o = obj! {"t": iso_ms(e.ts.div_euclid(1000)), "ts": e.ts, "type": kind(e), "visitor": hex(&e.visitor)};
        fields(&mut o, e);
        o.write(&mut s);
        s.push('\n');
    }
    Ok((s, evs.len()))
}
fn fields(o: &mut J, e: &Ev) {
    for (k, v) in DIM_NAMES.iter().zip(&e.strs).filter(|x| !x.1.is_empty()) {
        o.set(k, v);
    }
}
fn channel(e: &Ev) -> Option<&'static str> {
    let (m, h) = (&e.strs[dim::UTM_MEDIUM], &e.strs[dim::REF_HOST]);
    if !m.is_empty() { Some(channels::of_medium(m)) } else { (!h.is_empty()).then(|| channels::of_host(h)) }
}

/// GET /api/v1/raw/<site>/<day>.<format>: (the file, events in it)
pub async fn file(site: &Site<'_>, v: &View, day: &str, format: &str, tz: &str) -> Res<(Vec<u8>, usize)> {
    let evs = events(site, v, day, tz).await?;
    let sp = evs.first().map_or(vec![], |f| spans(tz, f.ts, evs[evs.len() - 1].ts + 1));
    let local = |us: i64| us + sp.iter().find(|s| us < s.0).or(sp.last()).map_or(0, |s| s.1);
    if format == "parquet" {
        return Ok((parquet(&evs, &local, &obj! {"format": "humble-raw/1", "site": &site.host, "day": day, "tz": tz}.to_string()), evs.len()));
    }
    let iso = |us: i64| format!("{}{:03}", iso_ms(us.div_euclid(1000)).trim_end_matches('Z'), us.rem_euclid(1000));
    let mut s = String::new();
    for e in &evs {
        let mut o = obj! {"time": iso(e.ts) + "Z", "local_time": iso(local(e.ts)), "type": kind(e), "visitor": hex(&e.visitor), "session": &e.session}.with_opt("channel", channel(e));
        fields(&mut o, e);
        o.write(&mut s);
        s.push('\n');
    }
    Ok((if format == "ndjson" { s.into_bytes() } else { gzip(s.as_bytes()) }, evs.len()))
}

pub fn gzip(b: &[u8]) -> Vec<u8> {
    let mut o = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255];
    o.extend(miniz_oxide::deflate::compress_to_vec(b, 5));
    o.extend_from_slice(&crc32(b).to_le_bytes());
    o.extend_from_slice(&(b.len() as u32).to_le_bytes());
    o
}

/// CRC-32 (IEEE), as in gzip
pub fn crc32(b: &[u8]) -> u32 {
    const T: [u32; 256] = {
        let (mut t, mut i) = ([0u32; 256], 0);
        while i < 256 {
            let (mut c, mut k) = (i as u32, 0);
            while k < 8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
                k += 1;
            }
            t[i] = c;
            i += 1;
        }
        t
    };
    !b.iter().fold(!0, |c, x| T[((c ^ *x as u32) & 255) as usize] ^ (c >> 8))
}

// ------------------------------------------------------------------------------------------- Parquet

/// Thrift's compact encoding, as much as Parquet's headers need.
#[derive(Default)]
struct Thrift {
    b: Vec<u8>,
    last: Vec<i16>,
}
impl Thrift {
    fn var(&mut self, mut n: u64) {
        while n > 127 {
            self.b.push(n as u8 & 127 | 128);
            n >>= 7;
        }
        self.b.push(n as u8);
    }
    fn field(&mut self, id: i16, t: u8) {
        let last = self.last.last_mut().unwrap();
        self.b.push(((id - *last) as u8) << 4 | t);
        *last = id;
    }
    /// i32 and i64 fields
    fn int(&mut self, id: i16, t: u8, v: i64) {
        self.field(id, t);
        self.var(((v << 1) ^ (v >> 63)) as u64);
    }
    fn i32(&mut self, id: i16, v: i64) {
        self.int(id, 5, v);
    }
    fn i64(&mut self, id: i16, v: i64) {
        self.int(id, 6, v);
    }
    fn text(&mut self, id: i16, s: &str) {
        self.field(id, 8);
        self.raw_text(s);
    }
    fn raw_text(&mut self, s: &str) {
        self.var(s.len() as u64);
        self.b.extend_from_slice(s.as_bytes());
    }
    fn list(&mut self, id: i16, t: u8, n: usize) {
        self.field(id, 9);
        if n < 15 {
            self.b.push((n as u8) << 4 | t);
        } else {
            self.b.push(0xf0 | t);
            self.var(n as u64);
        }
    }
    fn open(&mut self) {
        self.last.push(0);
    }
    fn close(&mut self) {
        self.b.push(0);
        self.last.pop();
    }
    fn inner(&mut self, id: i16, f: impl FnOnce(&mut Thrift)) {
        self.field(id, 12);
        self.open();
        f(self);
        self.close();
    }
}

enum Col {
    /// microseconds; true: UTC, false: wall clock
    Time(bool, Vec<i64>),
    /// strings; true: never null
    Text(bool, Vec<Option<String>>),
}
const INT64: i64 = 2;
const BYTES: i64 = 6;
const GZIP: i64 = 2;
const PLAIN: i64 = 0;
const RLE: i64 = 3;
const RLE_DICT: i64 = 8;

/// one bit-packed run of all values
fn bit_packed(o: &mut Vec<u8>, v: impl ExactSizeIterator<Item = u32>, width: u32) {
    let groups = v.len().div_ceil(8);
    let mut t = Thrift::default();
    t.var((groups as u64) << 1 | 1);
    o.append(&mut t.b);
    let end = o.len() + groups * width as usize;
    let (mut acc, mut n) = (0u64, 0);
    for x in v {
        acc |= (x as u64) << n;
        n += width;
        while n >= 8 {
            o.push(acc as u8);
            acc >>= 8;
            n -= 8;
        }
    }
    if n > 0 {
        o.push(acc as u8);
    }
    o.resize(end, 0);
}
/// a page with its header; kind: 0 data, 2 dictionary
fn page(o: &mut Vec<u8>, kind: i64, n: usize, enc: i64, raw: &[u8]) -> usize {
    let z = gzip(raw);
    let mut t = Thrift::default();
    t.open();
    t.i32(1, kind);
    t.i32(2, raw.len() as i64);
    t.i32(3, z.len() as i64);
    t.inner(if kind == 0 { 5 } else { 7 }, |t| {
        t.i32(1, n as i64);
        t.i32(2, enc);
        if kind == 0 {
            t.i32(3, RLE);
            t.i32(4, RLE);
        }
    });
    t.close();
    o.extend_from_slice(&t.b);
    o.extend_from_slice(&z);
    t.b.len() + raw.len()
}

fn parquet(evs: &[Ev], local: &dyn Fn(i64) -> i64, meta: &str) -> Vec<u8> {
    let text = |f: &dyn Fn(&Ev) -> String| Col::Text(true, evs.iter().map(|e| Some(f(e))).collect());
    let mut cols: Vec<(&str, Col)> = vec![
        ("time", Col::Time(true, evs.iter().map(|e| e.ts).collect())),
        ("local_time", Col::Time(false, evs.iter().map(|e| local(e.ts)).collect())),
        ("type", text(&|e| kind(e).into())),
        ("visitor", text(&|e| hex(&e.visitor))),
        ("session", text(&|e| e.session.clone())),
        ("channel", Col::Text(false, evs.iter().map(|e| channel(e).map(String::from)).collect())),
    ];
    for (i, d) in DIM_NAMES.iter().enumerate() {
        cols.push((d, Col::Text(false, evs.iter().map(|e| Some(e.strs[i].clone()).filter(|s| !s.is_empty())).collect())));
    }
    let mut o = b"PAR1".to_vec();
    let mut groups = Thrift::default();
    let starts: Vec<usize> = (0..evs.len()).step_by(ROWS).collect();
    for &a in &starts {
        let b = evs.len().min(a + ROWS);
        let at = o.len();
        groups.open();
        groups.list(1, 12, cols.len());
        let mut total = 0;
        for (name, c) in &cols {
            let col_at = o.len();
            let mut dict_at = None;
            let mut size = 0;
            let mut data_at = o.len();
            match c {
                Col::Time(_, v) => {
                    let raw: Vec<u8> = v[a..b].iter().flat_map(|x| x.to_le_bytes()).collect();
                    size += page(&mut o, 0, b - a, PLAIN, &raw);
                }
                Col::Text(required, v) => {
                    let (mut dict, mut ids, mut at): (Vec<u8>, Vec<u32>, HashMap<&str, u32>) = (vec![], vec![], HashMap::new());
                    for s in v[a..b].iter().flatten() {
                        let n = at.len() as u32;
                        ids.push(*at.entry(s).or_insert_with(|| {
                            dict.extend_from_slice(&(s.len() as u32).to_le_bytes());
                            dict.extend_from_slice(s.as_bytes());
                            n
                        }));
                    }
                    let mut raw = Vec::new();
                    if !required {
                        let mut l = Vec::new();
                        bit_packed(&mut l, v[a..b].iter().map(|s| s.is_some() as u32), 1);
                        raw.extend_from_slice(&(l.len() as u32).to_le_bytes());
                        raw.append(&mut l);
                    }
                    let width = (32 - (at.len() as u32).saturating_sub(1).leading_zeros()).max(1);
                    raw.push(width as u8);
                    bit_packed(&mut raw, ids.into_iter(), width);
                    dict_at = Some(o.len());
                    size += page(&mut o, 2, at.len(), PLAIN, &dict);
                    data_at = o.len();
                    size += page(&mut o, 0, b - a, RLE_DICT, &raw);
                }
            }
            total += size;
            // ColumnChunk { file_offset, meta_data }
            groups.open();
            groups.i64(2, col_at as i64);
            groups.inner(3, |t| {
                let is_text = matches!(c, Col::Text(..));
                t.i32(1, if is_text { BYTES } else { INT64 });
                t.list(2, 5, if is_text { 3 } else { 1 });
                for e in if is_text { &[PLAIN, RLE, RLE_DICT][..] } else { &[PLAIN][..] } {
                    t.var((*e as u64) << 1);
                }
                t.list(3, 8, 1);
                t.raw_text(name);
                t.i32(4, GZIP);
                t.i64(5, (b - a) as i64);
                t.i64(6, size as i64);
                t.i64(7, (o.len() - col_at) as i64);
                t.i64(9, data_at as i64);
                if let Some(d) = dict_at {
                    t.i64(11, d as i64);
                }
            });
            groups.close();
        }
        groups.i64(2, total as i64);
        groups.i64(3, (b - a) as i64);
        groups.i64(5, at as i64);
        groups.close();
    }
    let mut t = Thrift::default();
    t.open();
    t.i32(1, 1);
    t.list(2, 12, cols.len() + 1);
    t.open();
    t.text(4, "root");
    t.i32(5, cols.len() as i64);
    t.close();
    for (name, c) in &cols {
        t.open();
        match c {
            Col::Time(utc, _) => {
                t.i32(1, INT64);
                t.i32(3, 0);
                t.text(4, name);
                // logicalType TIMESTAMP { isAdjustedToUTC, unit: MICROS }
                t.inner(10, |t| t.inner(8, |t| {
                    t.field(1, if *utc { 1 } else { 2 });
                    t.inner(2, |t| t.inner(2, |_| {}));
                }));
            }
            Col::Text(required, _) => {
                t.i32(1, BYTES);
                t.i32(3, !required as i64);
                t.text(4, name);
                t.i32(6, 0); // UTF8
            }
        }
        t.close();
    }
    t.i64(3, evs.len() as i64);
    t.list(4, 12, starts.len());
    t.b.append(&mut groups.b);
    t.list(5, 12, 1);
    t.open();
    t.text(1, "humble");
    t.text(2, meta);
    t.close();
    t.text(6, "humble humble-raw/1");
    t.close();
    o.extend_from_slice(&t.b);
    o.extend_from_slice(&(t.b.len() as u32).to_le_bytes());
    o.extend_from_slice(b"PAR1");
    o
}

/// the URLs of a range as one DuckDB list expression
fn duck_urls(base: &str, site: &str, from: &str, to: &str, format: &str) -> String {
    let pre = format!("{base}/api/v1/raw/{}/", crate::js::uri(site)).replace('%', "%%");
    format!("[strftime(d, '{pre}%Y-%m-%d.{format}') for d in range(DATE '{from}', DATE '{to}' + 1, INTERVAL 1 DAY)]")
}
/// the DuckDB script that loads a range into a table `events`
pub fn duck(base: &str, site: &str, from: &str, to: &str, format: &str) -> String {
    let urls = duck_urls(base, site, from, to, format);
    if format != "parquet" {
        return format!("-- {format}: read_json({urls}, format = 'newline_delimited')");
    }
    format!("INSTALL httpfs; LOAD httpfs;\nCREATE OR REPLACE SECRET humble (TYPE http, EXTRA_HTTP_HEADERS MAP {{'Authorization': 'Bearer <raw token>'}}, SCOPE '{base}/api/v1/raw/');\nSET force_download = true;\nCREATE OR REPLACE TABLE events AS SELECT * FROM read_parquet({urls});")
}
