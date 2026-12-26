//! The core's whole surface: one call(op, request) -> response, the same for every host (the
//! Worker, Node in tests). A message is
//!   u32 json_len | json | u32 nbuf | u32 len[nbuf] | bufs...      (little-endian)
//! Ops: 1 ingest, 2 compact (rebuild a day as an HBD1 blob; unused by the Worker), 3 plan, 4 execute, 5 info,
//! 6 events (segment or HBD1 blob -> framed events), 7 part (events -> HBD2 segment), 8 merge (segments
//! -> HBD2 segments over visitor ranges, optionally sealed with rollups), 9 inflate (stored chunks ->
//! raw chunks, for hosts that cache decompressed chunks).
use crate::codec;
use crate::day::{self, Day, NCOLS};
use crate::event::{self, Event};
use crate::fx;
use crate::ingest;
use crate::json::{self, write_int, Doc};
use crate::merge::{self, FULL_HI};
use crate::query::{self, Acc, Compiled, DayShape, Mode, ScanBuf};
use crate::rollup::{self, Rollup};
use crate::seg::{self, NCH};
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;

pub const VERSION: &str = "humble-core 0.2.0";

pub struct Msg<'a> {
    pub json: &'a [u8],
    pub bufs: Vec<&'a [u8]>,
}

fn rd32(b: &[u8], p: usize) -> usize {
    u32::from_le_bytes(b[p..p + 4].try_into().unwrap()) as usize
}

pub fn parse_msg(b: &[u8]) -> Result<Msg<'_>> {
    if b.len() < 8 {
        return Err(Error::BadMessage);
    }
    let jl = rd32(b, 0);
    if jl > b.len() - 8 {
        return Err(Error::BadMessage);
    }
    let json = &b[4..4 + jl];
    let mut p = 4 + jl;
    let n = rd32(b, p);
    p += 4;
    if n > (b.len() - p) / 4 {
        return Err(Error::BadMessage);
    }
    let mut bufs = Vec::with_capacity(n);
    let mut q = p + 4 * n;
    for i in 0..n {
        let l = rd32(b, p + 4 * i);
        if l > b.len() - q {
            return Err(Error::BadMessage);
        }
        bufs.push(&b[q..q + l]);
        q += l;
    }
    if q != b.len() {
        return Err(Error::BadMessage);
    }
    Ok(Msg { json, bufs })
}

pub fn write_msg(json: &[u8], bufs: &[&[u8]]) -> Vec<u8> {
    let total = 8 + json.len() + 4 * bufs.len() + bufs.iter().map(|x| x.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(json);
    out.extend_from_slice(&(bufs.len() as u32).to_le_bytes());
    for x in bufs {
        out.extend_from_slice(&(x.len() as u32).to_le_bytes());
    }
    for x in bufs {
        out.extend_from_slice(x);
    }
    out
}

/// Runs one op; Err carries the reply too (`{"error":"Name"}`).
pub fn call(op: u32, req: &[u8]) -> core::result::Result<Vec<u8>, Vec<u8>> {
    reply(dispatch(op, req))
}

/// the JSON of a request without buffers, for the ops that are not here (core/rules/src/api.rs)
pub fn request(req: &[u8]) -> Result<&[u8]> {
    Ok(parse_msg(req)?.json)
}

pub fn reply(r: Result<Vec<u8>>) -> core::result::Result<Vec<u8>, Vec<u8>> {
    r.map_err(|e| {
        let mut b = Vec::new();
        b.extend_from_slice(b"{\"error\":\"");
        b.extend_from_slice(e.name().as_bytes());
        b.extend_from_slice(b"\"}");
        write_msg(&b, &[])
    })
}

fn dispatch(op: u32, req: &[u8]) -> Result<Vec<u8>> {
    let m = parse_msg(req)?;
    match op {
        1 => op_ingest(&m),
        2 => op_compact(&m),
        3 => op_plan(&m),
        4 => op_execute(&m),
        5 => {
            let mut j = Vec::new();
            j.extend_from_slice(b"{\"version\":\"");
            j.extend_from_slice(VERSION.as_bytes());
            j.extend_from_slice(b"\",\"ncols\":");
            write_int(&mut j, NCOLS as i64);
            j.extend_from_slice(b",\"nchunks\":");
            write_int(&mut j, NCH as i64);
            j.extend_from_slice(b",\"phys\":[");
            int_list(&mut j, &seg::PHYS.map(|x| x as u32));
            j.extend_from_slice(b"]}");
            Ok(write_msg(&j, &[]))
        }
        6 => op_events(&m),
        7 => op_part(&m),
        8 => op_merge(&m),
        9 => op_inflate(&m),
        10 => op_day_rollup(&m),
        11 => op_fx_block(&m),
        12 => op_fx_cols(&m),
        13 => op_rewrite(&m),
        14 => op_forget(&m),
        _ => Err(Error::UnknownOp),
    }
}

/// what the host says about a hit, from an `ingest` request
pub fn facts<'a>(doc: &'a json::Doc) -> Result<ingest::Facts<'a>> {
    let [body, ua, ip, country, city, ts, salt, sites, keep] = doc.fields(0, ["body", "ua", "ip", "country", "city", "ts", "salt", "sites", "keep"])?;
    let sites = match sites.filter(|&i| !doc.is_null(i)) {
        None => None,
        Some(i) => Some(doc.elems(i)?.into_iter().map(|e| doc.string(e)).collect::<Result<Vec<_>>>()?),
    };
    let keep = match keep.filter(|&i| !doc.is_null(i)) {
        None => Vec::new(),
        Some(i) => doc.elems(i)?.into_iter().map(|e| doc.string(e)).collect::<Result<Vec<_>>>()?,
    };
    Ok(ingest::Facts {
        body: doc.str_or(body, b"")?,
        ua: doc.str_or(ua, b"")?,
        ip: doc.str_or(ip, b"")?,
        country: doc.str_or(country, b"")?,
        city: doc.str_or(city, b"")?,
        ts: doc.i64_or(ts, 0)?,
        salt: doc.str_or(salt, b"")?,
        sites,
        keep,
    })
}

fn op_ingest(m: &Msg) -> Result<Vec<u8>> {
    let mut rec = Vec::new();
    let b = ingest::build(&facts(&json::parse(m.json)?)?, &mut rec)?;
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"site\":");
    json::write_str(&mut j, &b.site);
    j.extend_from_slice(b",\"day\":");
    write_int(&mut j, b.day);
    j.extend_from_slice(b",\"type\":");
    write_int(&mut j, b.typ as i64);
    j.extend_from_slice(b",\"ts\":");
    write_int(&mut j, b.ts);
    if let Some((path, title)) = &b.title {
        j.extend_from_slice(b",\"path\":");
        json::write_str(&mut j, path);
        j.extend_from_slice(b",\"title\":");
        json::write_str(&mut j, title);
    }
    j.push(b'}');
    Ok(write_msg(&j, &[&rec]))
}

fn int_list(j: &mut Vec<u8>, v: &[u32]) {
    for (i, o) in v.iter().enumerate() {
        if i > 0 {
            j.push(b',');
        }
        write_int(j, *o as i64);
    }
}

fn op_compact(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [site, dayf] = doc.fields(0, ["site", "day"])?;
    let site = doc.req_str(site)?;
    let dayn = doc.req_i64(dayf)?;
    if m.bufs.len() != 2 {
        return Err(Error::BadMessage);
    }
    let mut evs: Vec<Event> = Vec::new();
    if !m.bufs[0].is_empty() {
        let old = day::decode(&day::split_blob(m.bufs[0])?)?;
        if old.day != dayn || old.site != site {
            return Err(Error::WrongSiteOrDay);
        }
        old.to_events(&mut evs)?;
    }
    event::decode_framed(m.bufs[1], &mut evs)?;
    let d = day::build(site, dayn, &evs)?;
    drop(evs);
    let e = day::encode(&d);
    let ru = rollup::build(&d);
    let re = rollup::encode(&ru);
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"n\":");
    write_int(&mut j, d.n as i64);
    j.extend_from_slice(b",\"visitors\":");
    write_int(&mut j, d.nusers as i64);
    j.extend_from_slice(b",\"sessions\":");
    write_int(&mut j, d.nsess as i64);
    j.extend_from_slice(b",\"offs\":[");
    int_list(&mut j, &e.offs);
    j.extend_from_slice(b"],\"roffs\":[");
    int_list(&mut j, &re.offs);
    j.extend_from_slice(b"],\"blob_len\":");
    write_int(&mut j, e.blob.len() as i64);
    j.extend_from_slice(b",\"rollup_len\":");
    write_int(&mut j, re.blob.len() as i64);
    j.push(b'}');
    Ok(write_msg(&j, &[&e.blob, &re.blob]))
}

fn op_events(m: &Msg) -> Result<Vec<u8>> {
    if m.bufs.len() != 1 {
        return Err(Error::BadMessage);
    }
    let mut arena = Vec::new();
    let d = decode_whole(m.bufs[0], &mut arena)?;
    let mut evs = Vec::new();
    d.to_events(&mut evs)?;
    let mut b = Vec::new();
    let mut one = Vec::new();
    for e in &evs {
        one.clear();
        event::encode(&mut one, e);
        b.extend_from_slice(&(one.len() as u32).to_le_bytes());
        b.extend_from_slice(&one);
    }
    Ok(write_msg(b"{}", &[&b]))
}

/// 13 rewrite: {keep?: [param...], drop_dim?, drop_value?} + [framed events] -> [framed events] through the
/// ingest's URL hygiene (ingest::rewrite_events): for data stored under older URL rules.
fn op_rewrite(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [keep, ddim, dval] = doc.fields(0, ["keep", "drop_dim", "drop_value"])?;
    let keep = match keep.filter(|&i| !doc.is_null(i)) {
        None => Vec::new(),
        Some(i) => doc.elems(i)?.into_iter().map(|e| doc.string(e)).collect::<Result<Vec<_>>>()?,
    };
    let drop = match ddim.filter(|&i| !doc.is_null(i)) {
        None => None,
        Some(i) => Some((event::dim_index(doc.string(i)?).ok_or(Error::BadMessage)?, doc.req_str(dval)?)),
    };
    if m.bufs.len() != 1 {
        return Err(Error::BadMessage);
    }
    let mut evs: Vec<Event> = Vec::new();
    event::decode_framed(m.bufs[0], &mut evs)?;
    let mut out = Vec::new();
    let (changed, dropped) = ingest::rewrite_events(&evs, &keep, drop, &mut out);
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"n\":");
    write_int(&mut j, evs.len() as i64);
    j.extend_from_slice(b",\"changed\":");
    write_int(&mut j, changed as i64);
    j.extend_from_slice(b",\"dropped\":");
    write_int(&mut j, dropped as i64);
    j.push(b'}');
    Ok(write_msg(&j, &[&out]))
}

/// Raw chunks of a whole HBD2 object, or None for an HBD1 blob.
fn inflate_whole(obj: &[u8]) -> Result<Option<Vec<Option<Cow<'_, [u8]>>>>> {
    if obj.len() >= 4 && &obj[0..4] == day::MAGIC {
        return Ok(None);
    }
    Ok(Some(seg::inflate(&seg::split(obj)?)?))
}

/// A whole HBD2 segment or HBD1 day blob as a fully decoded day. `arena` keeps the raw chunks.
fn decode_whole<'a>(obj: &'a [u8], arena: &'a mut Vec<Option<Cow<'a, [u8]>>>) -> Result<Day<'a>> {
    match inflate_whole(obj)? {
        None => day::decode(&day::split_blob(obj)?),
        Some(raw) => {
            *arena = raw;
            day::decode(&seg::cols_of(arena))
        }
    }
}

fn write_seg(j: &mut Vec<u8>, e: &seg::Encoded) {
    let m = &e.meta;
    j.extend_from_slice(b"{\"level\":");
    write_int(j, m.level as i64);
    for (name, v) in [
        (&b",\"lo\":"[..], m.lo as i64),
        (b",\"hi\":", m.hi as i64),
        (b",\"tmin\":", m.tmin),
        (b",\"tmax\":", m.tmax),
        (b",\"n\":", m.n as i64),
        (b",\"visitors\":", m.nusers as i64),
        (b",\"sessions\":", m.nsess as i64),
        (b",\"len\":", e.obj.len() as i64),
    ] {
        j.extend_from_slice(name);
        write_int(j, v);
    }
    j.extend_from_slice(if m.rollup { b",\"sealed\":true,\"offs\":[" } else { b",\"sealed\":false,\"offs\":[" });
    int_list(j, &e.offs);
    j.extend_from_slice(b"]}");
}

fn codec_of(doc: &Doc, f: Option<usize>) -> Result<u8> {
    let c = match f.filter(|&i| !doc.is_null(i)) {
        None => codec::LZ4,
        Some(i) => doc.int(i, 0, 255)? as u8,
    };
    if !codec::supported(c) {
        return Err(Error::BadMessage);
    }
    Ok(c)
}

/// 7 part: {site, day, level?, codec?} + [framed events] -> one unsealed segment.
fn op_part(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [site, dayf, level, codecf] = doc.fields(0, ["site", "day", "level", "codec"])?;
    let site = doc.req_str(site)?;
    let dayn = doc.req_i64(dayf)?;
    let level = doc.i64_or(level, 0)?.clamp(0, 1 << 20) as u32;
    let codec = codec_of(&doc, codecf)?;
    if m.bufs.len() != 1 {
        return Err(Error::BadMessage);
    }
    let mut evs: Vec<Event> = Vec::new();
    event::decode_framed(m.bufs[0], &mut evs)?;
    if evs.is_empty() {
        return Err(Error::BadMessage);
    }
    let d = day::build(site, dayn, &evs)?;
    drop(evs);
    let e = seg::encode(&d, None, level, 0, FULL_HI, codec);
    let mut j = Vec::new();
    write_seg(&mut j, &e);
    Ok(write_msg(&j, &[&e.obj]))
}

/// 8 merge: {site, day, level, seal, ranges?: [[lo, hi], ...], tail?, codec?} + [segments or HBD1
/// blobs in log order..., framed events if tail] -> one segment per non-empty range (sealed segments
/// carry rollups). Inputs must be whole objects.
fn op_merge(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [site, dayf, level, seal, ranges, tail, codecf] = doc.fields(0, ["site", "day", "level", "seal", "ranges", "tail", "codec"])?;
    let site = doc.req_str(site)?;
    let dayn = doc.req_i64(dayf)?;
    let level = doc.i64_or(level, 0)?.clamp(0, 1 << 20) as u32;
    let seal = doc.bool_or(seal, false)?;
    let tail = doc.bool_or(tail, false)?;
    let codec = codec_of(&doc, codecf)?;
    let mut rs: Vec<(u32, u64)> = Vec::new();
    match ranges.filter(|&i| !doc.is_null(i)) {
        None => rs.push((0, FULL_HI)),
        Some(ri) => {
            for e in doc.elems(ri)? {
                let v = doc.elems(e)?;
                if v.len() != 2 {
                    return Err(Error::BadMessage);
                }
                let lo = doc.int(v[0], 0, u32::MAX as i64)? as u32;
                let hi = doc.int(v[1], 1, FULL_HI as i64)? as u64;
                if (lo as u64) >= hi {
                    return Err(Error::BadMessage);
                }
                rs.push((lo, hi));
            }
        }
    }
    let nseg = m.bufs.len() - tail as usize;
    if m.bufs.is_empty() || (nseg == 0 && !tail) || rs.len() > 1024 {
        return Err(Error::BadMessage);
    }
    let mut arenas: Vec<Option<Vec<Option<Cow<[u8]>>>>> = Vec::with_capacity(nseg);
    for b in &m.bufs[..nseg] {
        arenas.push(inflate_whole(b)?);
    }
    let mut days: Vec<Day> = Vec::with_capacity(nseg + 1);
    for (b, a) in m.bufs[..nseg].iter().zip(&arenas) {
        let d = match a {
            None => day::decode(&day::split_blob(b)?)?,
            Some(raw) => day::decode(&seg::cols_of(raw))?,
        };
        if d.has.iter().any(|&x| !x) {
            return Err(Error::BadEncoding);
        }
        days.push(d);
    }
    let mut tevs: Vec<Event> = Vec::new();
    if tail {
        event::decode_framed(m.bufs[nseg], &mut tevs)?;
        if !tevs.is_empty() {
            days.push(day::build(site, dayn, &tevs)?);
        }
    }
    let ins: Vec<&Day> = days.iter().collect();
    let mut outs: Vec<seg::Encoded> = Vec::new();
    for &(lo, hi) in &rs {
        let d = merge::merge(site, dayn, &ins, lo, hi)?;
        if d.n == 0 {
            continue;
        }
        let ru = if seal { Some(rollup::build(&d)) } else { None };
        outs.push(seg::encode(&d, ru.as_ref(), level, lo, hi, codec));
    }
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"segs\":[");
    for (i, e) in outs.iter().enumerate() {
        if i > 0 {
            j.push(b',');
        }
        write_seg(&mut j, e);
    }
    j.extend_from_slice(b"]}");
    let bufs: Vec<&[u8]> = outs.iter().map(|e| &e.obj[..]).collect();
    Ok(write_msg(&j, &bufs))
}

/// 14 forget: a sealed segment -> the same one without its visitors' ids.
fn op_forget(m: &Msg) -> Result<Vec<u8>> {
    let [obj] = m.bufs[..] else { return Err(Error::BadMessage) };
    let e = seg::forget(obj)?;
    let mut j = b"{\"segs\":[".to_vec();
    write_seg(&mut j, &e);
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[&e.obj]))
}

/// 10 day rollup: {site, day, level?, codec?} + per sealed shard of one closed day its META and rollup
/// chunks (physical positions 0..=NSECS, one Range read each) -> one rollup-only segment with the summed
/// rollup. Shards must be sealed and visitor-disjoint; their rollups then add up exactly.
fn op_day_rollup(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [_site, dayf, codecf] = doc.fields(0, ["site", "day", "codec"])?;
    let dayn = doc.req_i64(dayf)?;
    let codec = codec_of(&doc, codecf)?;
    let per = rollup::NSECS + 1;
    if m.bufs.is_empty() || m.bufs.len() % per != 0 || m.bufs.len() / per > 4096 {
        return Err(Error::BadMessage);
    }
    let k = m.bufs.len() / per;
    let mut metas: Vec<seg::Meta> = Vec::with_capacity(k);
    let mut raws: Vec<Vec<Option<Cow<[u8]>>>> = Vec::with_capacity(k);
    for i in 0..k {
        let mut a = [None; NCH];
        for p in 0..per {
            a[seg::PHYS[p] as usize] = Some(m.bufs[i * per + p]).filter(|x| !x.is_empty());
        }
        let raw = seg::inflate(&a)?;
        let meta = seg::get_meta(raw[seg::META].as_deref().ok_or(Error::BadEncoding)?)?;
        if !meta.rollup {
            return Err(Error::BadQuery);
        }
        metas.push(meta);
        raws.push(raw);
    }
    let mut order: Vec<usize> = (0..k).collect();
    order.sort_by_key(|&i| metas[i].lo);
    for w in order.windows(2) {
        if metas[w[0]].hi > metas[w[1]].lo as u64 {
            return Err(Error::BadMessage); // overlapping visitor ranges would count visitors twice
        }
    }
    let mut rs: Vec<Rollup> = Vec::with_capacity(k);
    for raw in &raws {
        let mut r = Rollup::default();
        seg::decode_rollup(raw, &mut r)?;
        if r.day != dayn {
            return Err(Error::WrongSiteOrDay);
        }
        rs.push(r);
    }
    let sum = rollup::sum(&rs)?;
    let meta = seg::Meta {
        level: metas.iter().map(|x| x.level).max().unwrap_or(0) + 1,
        lo: 0,
        hi: FULL_HI,
        tmin: metas.iter().map(|x| x.tmin).min().unwrap_or(0),
        tmax: metas.iter().map(|x| x.tmax).max().unwrap_or(0),
        n: metas.iter().map(|x| x.n).sum(),
        nusers: metas.iter().map(|x| x.nusers).sum(),
        nsess: metas.iter().map(|x| x.nsess).sum(),
        rollup: true,
    };
    let e = seg::encode_rollup_only(&sum, meta, codec);
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"segs\":[");
    write_seg(&mut j, &e);
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[&e.obj[..]]))
}

/// 12 fx cols: {site, filters, open?} -> {"chunks": physical chunk ids} a filter-set block needs from
/// every segment of a day (open: from every part of an open day).
fn op_fx_cols(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [openf] = doc.fields(0, ["open"])?;
    let c = query::compile(&doc, 0)?;
    let mut cols = [false; NCOLS];
    if doc.bool_or(openf, false)? {
        query::fx_open_cols(&c, &mut cols);
    } else {
        query::fx_cols(&c, &mut cols);
    }
    let phys: Vec<u32> = (0..NCH as u32).filter(|&p| (seg::PHYS[p as usize] as usize) < NCOLS && cols[seg::PHYS[p as usize] as usize]).collect();
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"chunks\":[");
    int_list(&mut j, &phys);
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[]))
}

/// 11 fx block: {site, filters, k, day, nseg, codec?} + per segment the chunks of `fx cols` (in that
/// order) -> one stored filter-set block for the day (fx.rs). The segments must be the day's
/// visitor-disjoint slices: every sealed shard, or its single segment. open: the segments are all parts
/// of an open day (chunks of `fx cols` with open), and one more buf holds the day's framed log tail
/// events; the block is computed over their merge.
fn op_fx_block(m: &Msg) -> Result<Vec<u8>> {
    Ok(write_msg(b"{}", &[&fx_block(m.json, &m.bufs, 0, FULL_HI, &mut Bench::default())?]))
}

/// One thread's memory for decoded days, used again for every piece it does.
#[derive(Default)]
pub struct Bench {
    raw: Vec<u8>,
    days: Vec<Day<'static>>,
}
impl Bench {
    fn decode<'b>(days: &mut Vec<Day<'static>>, raw: &'b [Option<&'b [u8]>; NCH]) -> Result<Day<'b>> {
        let mut d = days.pop().unwrap_or_default().emptied();
        d.decode_into(&seg::cols_of(raw))?;
        Ok(d)
    }
}

/// The block of op 11, called directly. An open day may be asked for in slices, the visitors in [lo, hi): no visitor is
/// in two of them, so `fx::join_set_blocks` adds them up to the block of the whole day.
pub fn fx_block(json: &[u8], bufs: &[&[u8]], lo: u32, hi: u64, bench: &mut Bench) -> Result<Vec<u8>> {
    let doc = json::parse(json)?;
    let [kf, dayf, nsegf, codecf, openf] = doc.fields(0, ["k", "day", "nseg", "codec", "open"])?;
    let c = query::compile(&doc, 0)?;
    let k = doc.int(kf.ok_or(Error::MissingField)?, 0, rollup::NSLOTS as i64 - 1)? as u32;
    let dayn = doc.req_i64(dayf)?;
    let open = doc.bool_or(openf, false)?;
    let nseg = doc.int(nsegf.ok_or(Error::MissingField)?, if open { 0 } else { 1 }, 4096)? as usize;
    let codec = codec_of(&doc, codecf)?;
    let mut cols = [false; NCOLS];
    if open {
        query::fx_open_cols(&c, &mut cols);
    } else {
        query::fx_cols(&c, &mut cols);
    }
    let phys: Vec<usize> = (0..NCH).filter(|&p| (seg::PHYS[p] as usize) < NCOLS && cols[seg::PHYS[p] as usize]).collect();
    if bufs.len() != nseg * phys.len() + open as usize {
        return Err(Error::BadMessage);
    }
    let mut stored = Vec::with_capacity(nseg);
    for i in 0..nseg {
        let mut a = [None; NCH];
        for (q, &p) in phys.iter().enumerate() {
            a[seg::PHYS[p] as usize] = Some(bufs[i * phys.len() + q]).filter(|x| !x.is_empty());
        }
        stored.push(a);
    }
    let Bench { raw, days } = bench;
    let raws = seg::inflate_in(&stored, raw)?;
    let mut ds: Vec<Day> = Vec::with_capacity(nseg + 1);
    for raw in &raws {
        let d = Bench::decode(days, raw)?;
        if d.day != dayn || d.site != c.site {
            return Err(Error::WrongSiteOrDay);
        }
        ds.push(d);
    }
    let blk = if open {
        ds.extend(tail_day(c.site, dayn, bufs[nseg * phys.len()])?);
        let ins: Vec<&Day> = ds.iter().collect();
        if ins.is_empty() { fx::Block::default() } else { query::fx_block(&c, core::slice::from_ref(&merge::merge(c.site, dayn, &ins, lo, hi)?), k)? }
    } else {
        query::fx_block(&c, &ds, k)?
    };
    let out = fx::encode_set_block(&blk, k, codec);
    days.extend(ds.into_iter().map(Day::emptied));
    Ok(out)
}

/// A day's framed log tail as one more part of it, if it has any events.
fn tail_day<'a>(site: &'a [u8], dayn: i64, framed: &'a [u8]) -> Result<Option<Day<'a>>> {
    let mut all = Vec::new();
    event::decode_framed(framed, &mut all)?;
    let evs: Vec<Event> = all.into_iter().filter(|e| e.site == site && event::day_of(e.ts) == dayn).collect();
    if evs.is_empty() { Ok(None) } else { day::build(site, dayn, &evs).map(Some) }
}

/// 9 inflate: stored chunks -> the same chunks stored raw (codec 0), so a host can cache them decoded.
fn op_inflate(m: &Msg) -> Result<Vec<u8>> {
    let mut outs: Vec<Vec<u8>> = Vec::with_capacity(m.bufs.len());
    for b in &m.bufs {
        let raw = codec::get(b)?;
        let mut o = Vec::with_capacity(raw.len() + 6);
        codec::put(&mut o, &raw, codec::RAW);
        outs.push(o);
    }
    let bufs: Vec<&[u8]> = outs.iter().map(|x| &x[..]).collect();
    Ok(write_msg(b"{}", &bufs))
}

fn in_range(c: &Compiled, day: i64) -> bool {
    c.from < c.to && day >= event::day_of(c.from) && day <= event::day_of(c.to - 1)
}

fn compile_all<'a>(doc: &'a Doc, qi: Option<usize>) -> Result<Vec<Compiled<'a>>> {
    doc.elems(qi.ok_or(Error::MissingField)?)?.into_iter().map(|i| query::compile(doc, i)).collect()
}

/// A day of the plan/execute JSON: {day, tail, segs: [{sealed, rollup_only?, chunks?}]}. A rollup-only
/// segment (the day rollup of a closed day's shards) answers rollup-mode queries in their place; the
/// host lists it only while it is current.
struct PlanDay {
    shape: DayShape,
    /// per segment: sealed, rollup only, physical chunk ids
    segs: Vec<(bool, bool, Vec<u32>)>,
    has_r: bool,
}

fn parse_days(doc: &Doc, days: Option<usize>) -> Result<Vec<PlanDay>> {
    let mut out = Vec::new();
    for i in doc.elems(days.ok_or(Error::MissingField)?)? {
        let [day, tail, segs] = doc.fields(i, ["day", "tail", "segs"])?;
        let mut sv = Vec::new();
        if let Some(si) = segs.filter(|&k| !doc.is_null(k)) {
            for e in doc.elems(si)? {
                let [sealed, ro, chunks] = doc.fields(e, ["sealed", "rollup_only", "chunks"])?;
                let ch = u32_list(doc, chunks)?;
                if ch.iter().any(|&c| c as usize >= NCH) {
                    return Err(Error::BadMessage);
                }
                let ro = doc.bool_or(ro, false)?;
                sv.push((doc.bool_or(sealed, false)? || ro, ro, ch));
            }
        }
        let nr = sv.iter().filter(|s| s.1).count();
        if sv.len() > 4096 || nr > 1 || (nr == 1 && sv.len() == 1) {
            return Err(Error::BadMessage);
        }
        let shards = sv.iter().filter(|s| !s.1);
        let shape = DayShape { day: doc.req_i64(day)?, tail: doc.bool_or(tail, false)?, nseg: sv.len() - nr, sealed: shards.clone().all(|s| s.0) };
        // a day rollup stands for sealed shards only
        if nr == 1 && !shape.sealed {
            return Err(Error::BadMessage);
        }
        out.push(PlanDay { shape, segs: sv, has_r: nr == 1 });
    }
    Ok(out)
}

/// 3 plan: {queries, days: [{day, tail, segs: [{sealed}]}], use_rollups} -> per day the physical
/// chunks to fetch from every segment.
fn op_plan(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [qs, days, ur, fxf, fof, fpf] = doc.fields(0, ["queries", "days", "use_rollups", "fx", "fx_open", "fx_prefer"])?;
    let cs = compile_all(&doc, qs)?;
    let pds = parse_days(&doc, days)?;
    let use_rollups = doc.bool_or(ur, true)?;
    let fx_on = fx_mode(&doc, fxf, fof, fpf)?;
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"days\":[");
    let mut first = true;
    for pd in pds {
        let sh = pd.shape;
        if sh.nseg == 0 && !sh.tail {
            continue;
        }
        // chunks for the shards, and for the day rollup (if any)
        let mut need = [false; NCH];
        let mut need_r = [false; NCH];
        let mut any = false;
        let modes = modes(&cs, sh, use_rollups, fx_on);
        for (c, mode) in cs.iter().zip(&modes) {
            let Some(mode) = mode else { continue };
            any = true;
            let mut cols = [false; NCOLS];
            match mode {
                Mode::Rollup => {
                    let into = if pd.has_r { &mut need_r } else { &mut need };
                    query::rollup_sections(c, sh.day).iter().for_each(|&s| into[seg::sec(s as usize)] = true)
                }
                Mode::Scan => query::scan_cols(c, sh.day, &mut cols),
                Mode::Merge => query::merge_cols(c, &mut cols),
                Mode::Fx => {}
            }
            for (i, &x) in cols.iter().enumerate() {
                need[i] |= x;
            }
        }
        if !any {
            continue;
        }
        if !first {
            j.push(b',');
        }
        first = false;
        let phys: Vec<u32> = (0..NCH as u32).filter(|&p| need[seg::PHYS[p as usize] as usize]).collect();
        let phys_r: Vec<u32> = (0..NCH as u32).filter(|&p| need_r[seg::PHYS[p as usize] as usize]).collect();
        j.extend_from_slice(b"{\"day\":");
        write_int(&mut j, sh.day);
        j.extend_from_slice(if sh.tail { b",\"tail\":true,\"segs\":[" } else { b",\"tail\":false,\"segs\":[" });
        for (i, (sealed, ro, _)) in pd.segs.iter().enumerate() {
            if i > 0 {
                j.push(b',');
            }
            if *ro {
                j.extend_from_slice(b"{\"sealed\":true,\"rollup_only\":true,\"chunks\":[");
                int_list(&mut j, if sh.additive() { &phys_r } else { &[] });
            } else {
                j.extend_from_slice(if *sealed { b"{\"sealed\":true,\"chunks\":[" } else { b"{\"sealed\":false,\"chunks\":[" });
                int_list(&mut j, &phys);
            }
            j.extend_from_slice(b"]}");
        }
        j.extend_from_slice(b"],\"fx\":[");
        let (items, _) = fx_items(&cs, sh.day, &modes);
        for (i, (fj, k)) in items.iter().enumerate() {
            if i > 0 {
                j.push(b',');
            }
            j.extend_from_slice(b"{\"filters\":");
            j.extend_from_slice(fj);
            j.extend_from_slice(b",\"k\":");
            write_int(&mut j, *k as i64);
            if !sh.additive() {
                j.extend_from_slice(b",\"open\":true");
            }
            j.push(b'}');
        }
        j.extend_from_slice(b"]}");
    }
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[]))
}

fn fx_mode(doc: &Doc, fxf: Option<usize>, fof: Option<usize>, fpf: Option<usize>) -> Result<query::FxMode> {
    Ok(match (doc.bool_or(fxf, false)?, doc.bool_or(fof, false)?, doc.bool_or(fpf, false)?) {
        (false, _, _) => query::FxMode::Off,
        (true, false, _) => query::FxMode::Sealed,
        (true, true, false) => query::FxMode::All,
        (true, true, true) => query::FxMode::Prefer,
    })
}

/// How each query reads a day; None: it does not ask for that day. Finding out costs more than a small day's sums, so
/// it is done once.
fn modes(cs: &[Compiled], sh: DayShape, use_rollups: bool, fx_on: query::FxMode) -> Vec<Option<Mode>> {
    cs.iter().map(|c| in_range(c, sh.day).then(|| query::mode_for(c, sh, use_rollups, fx_on))).collect()
}

type FxItems = (Vec<(Vec<u8>, u32)>, Vec<Option<usize>>);
/// The filter-set blocks a day needs (canonical filters JSON, split slot), and per query which one
/// answers it (Fx-mode queries only). Plan and execute both derive it, so the host only passes blocks.
fn fx_items(cs: &[Compiled], day: i64, modes: &[Option<Mode>]) -> FxItems {
    let mut items: Vec<(Vec<u8>, u32)> = Vec::new();
    let mut per: Vec<Option<usize>> = alloc::vec![None; cs.len()];
    let mut any: Vec<(usize, Vec<u8>)> = Vec::new();
    for (qi, c) in cs.iter().enumerate() {
        if modes[qi] != Some(Mode::Fx) {
            continue;
        }
        let mut fj = Vec::new();
        query::filters_json(c, &mut fj);
        match query::fx_req(c, day) {
            Some(query::KReq::At(k)) => {
                per[qi] = Some(items.iter().position(|x| x.0 == fj && x.1 == k).unwrap_or_else(|| {
                    items.push((fj, k));
                    items.len() - 1
                }));
            }
            _ => any.push((qi, fj)),
        }
    }
    for (qi, fj) in any {
        per[qi] = Some(items.iter().position(|x| x.0 == fj).unwrap_or_else(|| {
            items.push((fj, 0));
            items.len() - 1
        }));
    }
    (items, per)
}

fn u32_list(doc: &Doc, f: Option<usize>) -> Result<Vec<u32>> {
    match f {
        None => Ok(Vec::new()),
        Some(i) => doc.elems(i)?.into_iter().map(|e| doc.int(e, 0, u32::MAX as i64).map(|v| v as u32)).collect(),
    }
}

/// 4 execute: the plan's days, and the bufs in plan order: per day, per segment its chunks (physical
/// order as listed), then the day's framed tail events if tail.
fn op_execute(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let x = Execute::new(&doc, &m.bufs, 1, 0)?;
    let mut sum = x.start();
    for i in 0..x.pieces.len() {
        x.add(i, &mut sum)?;
    }
    Ok(write_msg(&x.finish(sum), &[]))
}

/// One day of the plan with its bufs, or the visitors in [lo, hi) of an open day.
struct Piece {
    day: usize,
    lo: u32,
    hi: u64,
}
/// Op 4 in pieces that do not depend on each other. Every number is a sum over days, and over visitors within a day,
/// so any number of threads can each `add` some of the pieces to a `Sum` of its own; the joined sums are the answer,
/// whoever did what. This crate starts no thread: it only says what may be done at once.
pub struct Execute<'a> {
    cs: Vec<Compiled<'a>>,
    days: Vec<Work<'a>>,
    pieces: Vec<Piece>,
}
struct Work<'a> {
    pd: PlanDay,
    bufs: &'a [&'a [u8]],
    modes: Vec<Option<Mode>>,
    fx: FxItems,
}
pub struct Sum {
    accs: Vec<Acc>,
    sb: ScanBuf,
    bench: Bench,
}
impl Sum {
    pub fn join(&mut self, o: Sum) {
        for (a, b) in self.accs.iter_mut().zip(o.accs) {
            a.join(b);
        }
    }
}

impl<'a> Execute<'a> {
    /// `width`: how many threads there are, so an open day is cut into at most that many slices, of at least `grain`
    /// bytes each.
    pub fn new(doc: &'a Doc, bufs: &'a [&'a [u8]], width: usize, grain: usize) -> Result<Execute<'a>> {
        let [qs, days, ur, fxf, fof, fpf] = doc.fields(0, ["queries", "days", "use_rollups", "fx", "fx_open", "fx_prefer"])?;
        let cs = compile_all(doc, qs)?;
        let use_rollups = doc.bool_or(ur, true)?;
        let fx_on = fx_mode(doc, fxf, fof, fpf)?;
        let mut x = Execute { cs, days: Vec::new(), pieces: Vec::new() };
        let mut left = bufs;
        for pd in parse_days(doc, days)? {
            let modes = modes(&x.cs, pd.shape, use_rollups, fx_on);
            let fx = fx_items(&x.cs, pd.shape.day, &modes);
            let n = pd.segs.iter().map(|s| s.2.len()).sum::<usize>() + pd.shape.tail as usize + fx.0.len();
            let (own, rest) = left.split_at_checked(n).ok_or(Error::BadMessage)?;
            left = rest;
            if modes.iter().all(|m| m.is_none()) {
                continue;
            }
            let merges = modes.contains(&Some(Mode::Merge));
            let size: usize = own.iter().map(|b| b.len()).sum();
            for (lo, hi) in slices(if merges { width.min(size / grain.max(1)) } else { 1 }) {
                x.pieces.push(Piece { day: x.days.len(), lo, hi });
            }
            x.days.push(Work { pd, bufs: own, modes, fx });
        }
        if !left.is_empty() {
            return Err(Error::BadMessage);
        }
        Ok(x)
    }
    /// how many pieces there are
    pub fn pieces(&self) -> usize {
        self.pieces.len()
    }
    pub fn start(&self) -> Sum {
        Sum { accs: self.cs.iter().map(|_| Acc::default()).collect(), sb: ScanBuf::default(), bench: Bench::default() }
    }

    /// Does piece i.
    pub fn add(&self, i: usize, sum: &mut Sum) -> Result<()> {
        let Piece { day, lo, hi } = self.pieces[i];
        let Work { pd, bufs, modes, fx: (items, per) } = &self.days[day];
        let (sh, cs, Sum { accs, sb, bench: Bench { raw, days } }) = (pd.shape, &self.cs, sum);
        let site = cs.first().map_or(&b""[..], |c| c.site);
        let live = || modes.iter().enumerate().filter_map(|(qi, m)| m.map(|m| (qi, m)));
        let mut bufs = bufs.iter().copied();
        let mut next = || bufs.next().ok_or(Error::BadMessage);
        // stored chunks of every segment, by logical id
        let mut stored: Vec<[Option<&[u8]>; NCH]> = Vec::with_capacity(pd.segs.len());
        for (_, _, chunks) in &pd.segs {
            let mut a = [None; NCH];
            for &p in chunks {
                a[seg::PHYS[p as usize] as usize] = Some(next()?).filter(|x| !x.is_empty());
            }
            stored.push(a);
        }
        let tail = if sh.tail { Some(next()?) } else { None };
        // filter-set blocks: one buf per item (empty: no matching rows). They are of the whole day: its first slice adds them
        for (it, (_, k)) in items.iter().enumerate().filter(|_| lo == 0) {
            let b = next()?;
            let mine = (0..cs.len()).filter(|&qi| per[qi] == Some(it));
            if b.is_empty() {
                mine.for_each(|qi| accs[qi].fx_days += 1);
                continue;
            }
            let raw = codec::get(b)?;
            let (blk, bk) = fx::decode_set_block(&raw)?;
            if bk != *k {
                return Err(Error::BadMessage);
            }
            for qi in mine {
                accs[qi].fx_days += 1;
                query::apply_fx(&cs[qi], sh.day, *k, &blk, &mut accs[qi])?;
            }
        }
        let raws = seg::inflate_in(&stored, raw)?;
        if sh.additive() {
            for (qi, mode) in live() {
                match mode {
                    Mode::Rollup => accs[qi].rollup_days += 1,
                    Mode::Fx => {}
                    _ => accs[qi].scan_days += 1,
                }
            }
            for (si, raw) in raws.iter().enumerate() {
                let is_r = pd.segs[si].1;
                if is_r {
                    // the day rollup answers every rollup-mode query once for the whole day
                    let mut ru = Rollup::default();
                    let rollup_qs: Vec<usize> = live().filter(|x| x.1 == Mode::Rollup).map(|x| x.0).collect();
                    if rollup_qs.is_empty() {
                        continue;
                    }
                    if raw[seg::sec(0)].is_none() {
                        return Err(Error::BadQuery);
                    }
                    seg::decode_rollup(raw, &mut ru)?;
                    if ru.day != sh.day {
                        return Err(Error::BadMessage);
                    }
                    for qi in rollup_qs {
                        query::apply_rollup(&cs[qi], &ru, &mut accs[qi])?;
                    }
                    continue;
                }
                let has_secs = raw[seg::sec(0)].is_some();
                let has_cols = raw[day::C_HEADER].is_some();
                let mut ru = Rollup::default();
                if has_secs {
                    seg::decode_rollup(raw, &mut ru)?;
                    if ru.day != sh.day {
                        return Err(Error::BadMessage);
                    }
                }
                let d = if has_cols { Some(Bench::decode(days, raw)?) } else { None };
                if let Some(d) = &d {
                    if d.day != sh.day || d.site != site {
                        return Err(Error::BadMessage);
                    }
                }
                for (qi, mode) in live() {
                    let c = &cs[qi];
                    match mode {
                        Mode::Fx => {}
                        Mode::Rollup if pd.has_r => {}
                        Mode::Rollup => {
                            if !has_secs {
                                return Err(Error::BadQuery);
                            }
                            query::apply_rollup(c, &ru, &mut accs[qi])?
                        }
                        _ => query::scan_day(c, d.as_ref().ok_or(Error::BadQuery)?, &mut accs[qi], sb)?,
                    }
                }
                days.extend(d.map(Day::emptied));
            }
            return Ok(());
        }
        // open day: merged here only for the queries no filter-set block answers
        let mq: Vec<usize> = live().filter(|x| x.1 == Mode::Merge).map(|x| x.0).collect();
        if mq.is_empty() {
            return Ok(());
        }
        let mut ds: Vec<Day> = Vec::with_capacity(raws.len() + 1);
        for (si, raw) in raws.iter().enumerate() {
            if !pd.segs[si].1 {
                ds.push(Bench::decode(days, raw)?);
            }
        }
        if let Some(t) = tail {
            ds.extend(tail_day(site, sh.day, t)?);
        }
        if ds.is_empty() {
            return Ok(());
        }
        let ins: Vec<&Day> = ds.iter().collect();
        let d = merge::merge(site, sh.day, &ins, lo, hi)?;
        for &qi in &mq {
            accs[qi].merge_days += (lo == 0) as u32;
            query::scan_day(&cs[qi], &d, &mut accs[qi], sb)?;
        }
        drop(ins);
        days.extend(ds.into_iter().map(Day::emptied));
        Ok(())
    }

    /// The answer's JSON.
    pub fn finish(&self, sum: Sum) -> Vec<u8> {
        let mut j = Vec::new();
        j.extend_from_slice(b"{\"results\":[");
        for (i, (c, acc)) in self.cs.iter().zip(sum.accs).enumerate() {
            if i > 0 {
                j.push(b',');
            }
            let stats = [acc.rollup_days as i64, acc.scan_days as i64, acc.merge_days as i64, acc.scanned_rows as i64, acc.fx_days as i64];
            let rows = query::finish(c, acc);
            j.extend_from_slice(b"{\"rows\":");
            query::write_rows(&mut j, &rows);
            for (name, v) in [&b",\"stats\":{\"rollup_days\":"[..], b",\"scan_days\":", b",\"merge_days\":", b",\"scanned_rows\":", b",\"fx_days\":"].iter().zip(stats) {
                j.extend_from_slice(name);
                write_int(&mut j, v);
            }
            j.extend_from_slice(b"}}");
        }
        j.extend_from_slice(b"]}");
        j
    }
}

/// All visitors in n equal ranges of their (random) ids.
pub fn slices(n: usize) -> impl Iterator<Item = (u32, u64)> {
    let n = n.max(1) as u64;
    (0..n).map(move |i| ((i * FULL_HI / n) as u32, (i + 1) * FULL_HI / n))
}
