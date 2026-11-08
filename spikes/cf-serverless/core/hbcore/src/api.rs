//! The core's whole surface: one call(op, request) -> response, the same for every host (Wasm in
//! Workers and browsers, wazero in Go, the native CLI). A message is
//!   u32 json_len | json | u32 nbuf | u32 len[nbuf] | bufs...      (little-endian)
//! Ops: 1 ingest, 2 compact, 3 plan, 4 execute, 5 info, 6 events (day blob -> framed events).
use crate::day::{self, Day, NCOLS};
use crate::event::{self, Event};
use crate::ingest;
use crate::json::{self, write_int, Doc};
use crate::query::{self, Acc, Compiled, DayAvail, Mode, ScanBuf};
use crate::rollup::{self, Rollup, NSECS};
use crate::{Error, Result};
use alloc::vec::Vec;

pub const VERSION: &str = "humble-core 0.1.0";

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

/// Runs one op; Err carries the reply too (`{"error":"Name"}`), as the Zig core does.
pub fn call(op: u32, req: &[u8]) -> core::result::Result<Vec<u8>, Vec<u8>> {
    dispatch(op, req).map_err(|e| {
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
            j.push(b'}');
            Ok(write_msg(&j, &[]))
        }
        6 => op_events(&m),
        _ => Err(Error::UnknownOp),
    }
}

fn op_ingest(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [body, ua, ip, country, city, ts, salt, sites] = doc.fields(0, ["body", "ua", "ip", "country", "city", "ts", "salt", "sites"])?;
    let sites = match sites.filter(|&i| !doc.is_null(i)) {
        None => None,
        Some(i) => Some(doc.elems(i)?.into_iter().map(|e| doc.string(e)).collect::<Result<Vec<_>>>()?),
    };
    let f = ingest::Facts {
        body: doc.str_or(body, b"")?,
        ua: doc.str_or(ua, b"")?,
        ip: doc.str_or(ip, b"")?,
        country: doc.str_or(country, b"")?,
        city: doc.str_or(city, b"")?,
        ts: doc.i64_or(ts, 0)?,
        salt: doc.str_or(salt, b"")?,
        sites,
    };
    let mut rec = Vec::new();
    let (day, typ, ts, site) = ingest::build(&f, &mut rec)?;
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"site\":");
    json::write_str(&mut j, &site);
    j.extend_from_slice(b",\"day\":");
    write_int(&mut j, day);
    j.extend_from_slice(b",\"type\":");
    write_int(&mut j, typ as i64);
    j.extend_from_slice(b",\"ts\":");
    write_int(&mut j, ts);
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
    let d = day::decode(&day::split_blob(m.bufs[0])?)?;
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

fn in_range(c: &Compiled, day: i64) -> bool {
    c.from < c.to && day >= event::day_of(c.from) && day <= event::day_of(c.to - 1)
}

fn compile_all<'a>(doc: &'a Doc, qi: Option<usize>) -> Result<Vec<Compiled<'a>>> {
    doc.elems(qi.ok_or(Error::MissingField)?)?.into_iter().map(|i| query::compile(doc, i)).collect()
}

fn op_plan(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [qs, days, ur] = doc.fields(0, ["queries", "days", "use_rollups"])?;
    let cs = compile_all(&doc, qs)?;
    let avs: Vec<DayAvail> = doc.elems(days.ok_or(Error::MissingField)?)?.into_iter().map(|i| query::parse_day_avail(&doc, i)).collect::<Result<_>>()?;
    let use_rollups = doc.bool_or(ur, true)?;
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"days\":[");
    let mut first = true;
    for av in avs {
        let mut rsec = [false; NSECS];
        let mut need = [false; NCOLS];
        let mut any = false;
        for c in &cs {
            if !in_range(c, av.day) {
                continue;
            }
            any = true;
            match query::mode_for(c, av, use_rollups) {
                Mode::Rollup => query::rollup_sections(c, av.day).iter().for_each(|&s| rsec[s as usize] = true),
                Mode::Scan => query::scan_cols(c, av.day, &mut need),
                Mode::Merge => need = [true; NCOLS],
            }
        }
        if !any {
            continue;
        }
        if !av.blob {
            need = [false; NCOLS];
        }
        if !first {
            j.push(b',');
        }
        first = false;
        j.extend_from_slice(b"{\"day\":");
        write_int(&mut j, av.day);
        j.extend_from_slice(if av.tail { b",\"tail\":true,\"rollup\":[" } else { b",\"tail\":false,\"rollup\":[" });
        let idx = |v: &[bool]| v.iter().enumerate().filter(|x| *x.1).map(|x| x.0 as u32).collect::<Vec<u32>>();
        int_list(&mut j, &idx(&rsec));
        j.extend_from_slice(b"],\"cols\":[");
        int_list(&mut j, &idx(&need));
        j.extend_from_slice(b"]}");
    }
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[]))
}

struct ExecDay {
    day: i64,
    rollup: Vec<u32>,
    tail: bool,
    cols: Vec<u32>,
}

fn u32_list(doc: &Doc, f: Option<usize>) -> Result<Vec<u32>> {
    match f {
        None => Ok(Vec::new()),
        Some(i) => doc.elems(i)?.into_iter().map(|e| doc.int(e, 0, u32::MAX as i64).map(|v| v as u32)).collect(),
    }
}

fn op_execute(m: &Msg) -> Result<Vec<u8>> {
    let doc = json::parse(m.json)?;
    let [qs, days, ur] = doc.fields(0, ["queries", "days", "use_rollups"])?;
    let cs = compile_all(&doc, qs)?;
    let mut xds = Vec::new();
    for i in doc.elems(days.ok_or(Error::MissingField)?)? {
        let [day, rollup, tail, cols] = doc.fields(i, ["day", "rollup", "tail", "cols"])?;
        xds.push(ExecDay { day: doc.req_i64(day)?, rollup: u32_list(&doc, rollup)?, tail: doc.bool_or(tail, false)?, cols: u32_list(&doc, cols)? });
    }
    let use_rollups = doc.bool_or(ur, true)?;
    let mut accs: Vec<Acc> = cs.iter().map(|_| Acc::default()).collect();
    // per-day buffers, reused across days (the Zig core's per-day scratch arena)
    let mut ru = Rollup::default();
    let mut dbuf = Day::default();
    let mut sb = ScanBuf::default();
    let mut evs: Vec<Event> = Vec::new();
    let mut bi = 0;
    let mut next_buf = || -> Result<&[u8]> {
        let b = *m.bufs.get(bi).ok_or(Error::BadMessage)?;
        bi += 1;
        Ok(b)
    };
    for xd in &xds {
        let mut has_rollup = false;
        if !xd.rollup.is_empty() {
            let mut secs = [None; NSECS];
            for &si in &xd.rollup {
                if si as usize >= NSECS {
                    return Err(Error::BadMessage);
                }
                secs[si as usize] = Some(next_buf()?);
            }
            rollup::decode_into(&mut ru, &secs)?;
            if ru.day != xd.day {
                return Err(Error::BadMessage);
            }
            has_rollup = true;
        }
        let mut cols: day::Cols = [None; NCOLS];
        for &ci in &xd.cols {
            if ci as usize >= NCOLS {
                return Err(Error::BadMessage);
            }
            cols[ci as usize] = Some(next_buf()?);
        }
        let mut built: Option<Day> = None;
        let mut have_day = false;
        if xd.tail {
            let tail = next_buf()?;
            evs.clear();
            if !xd.cols.is_empty() {
                dbuf.decode_into(&cols)?;
                dbuf.to_events(&mut evs)?;
            }
            let site = cs.first().map_or(&b""[..], |c| c.site);
            let mut tevs = Vec::new();
            event::decode_framed(tail, &mut tevs)?;
            evs.extend(tevs.into_iter().filter(|e| e.site == site && event::day_of(e.ts) == xd.day));
            built = Some(day::build(site, xd.day, &evs)?);
            have_day = true;
        } else if !xd.cols.is_empty() {
            dbuf.decode_into(&cols)?;
            if dbuf.day != xd.day {
                return Err(Error::BadMessage);
            }
            have_day = true;
        }
        let d: &Day = built.as_ref().unwrap_or(&dbuf);
        for (c, acc) in cs.iter().zip(accs.iter_mut()) {
            if !in_range(c, xd.day) {
                continue;
            }
            let av = DayAvail { day: xd.day, blob: !xd.cols.is_empty(), rollup: has_rollup, tail: xd.tail };
            match query::mode_for(c, av, use_rollups) {
                Mode::Rollup => query::apply_rollup(c, &ru, acc)?,
                md => {
                    if have_day {
                        if d.site != c.site {
                            return Err(Error::BadMessage);
                        }
                        if md == Mode::Merge {
                            acc.merge_days += 1;
                        } else {
                            acc.scan_days += 1;
                        }
                        query::scan_day(c, d, acc, &mut sb)?;
                    }
                }
            }
        }
    }
    if bi != m.bufs.len() {
        return Err(Error::BadMessage);
    }
    let mut j = Vec::new();
    j.extend_from_slice(b"{\"results\":[");
    for (i, (c, acc)) in cs.iter().zip(accs).enumerate() {
        if i > 0 {
            j.push(b',');
        }
        let stats = [acc.rollup_days as i64, acc.scan_days as i64, acc.merge_days as i64, acc.scanned_rows as i64];
        let rows = query::finish(c, acc);
        j.extend_from_slice(b"{\"rows\":");
        query::write_rows(&mut j, &rows);
        for (name, v) in [&b",\"stats\":{\"rollup_days\":"[..], b",\"scan_days\":", b",\"merge_days\":", b",\"scanned_rows\":"].iter().zip(stats) {
            j.extend_from_slice(name);
            write_int(&mut j, v);
        }
        j.extend_from_slice(b"}}");
    }
    j.extend_from_slice(b"]}");
    Ok(write_msg(&j, &[]))
}
