//! Per-day rollups, computed at compaction from a whole day:
//!  - one table per dimension (and entry/exit page): pageviews, events, visitors, sessions, bounces,
//!    duration per value;
//!  - 15-minute slot tables: pageviews and events per slot, and prefix/suffix tables of visitors,
//!    sessions, bounces and duration (the visitors etc. with a pageview in slots [0,k) or [k,96)).
//! Because visitor ids rotate daily and sessions end at midnight, per-day numbers add up exactly over
//! days; prefix/suffix tables answer local-day pieces of a UTC day for zones on a 15-minute grid.
use crate::day::{self, Day};
use crate::enc;
use crate::event::{self, NDIMS};
use crate::{Error, Result};
use alloc::vec::Vec;

pub const NSLOTS: usize = 96;
pub const SLOT_US: i64 = 900_000_000;
/// props (the last dim) has no table; its index is reused
pub const T_ENTRY: usize = NDIMS - 1;
pub const T_EXIT: usize = NDIMS;
pub const NTABLES: usize = NDIMS + 1;
pub const MAGIC: &[u8; 4] = b"HBR2";
/// section 0: day and slot tables; 1+t: table t
pub const NSECS: usize = 1 + NTABLES;
pub const DIR_LEN: usize = 8 + 4 * (NSECS + 1);

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Metrics {
    pub pv: i64,
    pub ev: i64,
    pub vis: i64,
    pub ses: i64,
    pub bnc: i64,
    pub dur: i64,
}

impl core::ops::Add for Metrics {
    type Output = Metrics;
    fn add(self, y: Metrics) -> Metrics {
        Metrics { pv: self.pv + y.pv, ev: self.ev + y.ev, vis: self.vis + y.vis, ses: self.ses + y.ses, bnc: self.bnc + y.bnc, dur: self.dur + y.dur }
    }
}

impl core::ops::AddAssign for Metrics {
    fn add_assign(&mut self, y: Metrics) {
        *self = *self + y;
    }
}

#[derive(Default, Clone)]
pub struct Table<'a> {
    pub keys: Vec<&'a [u8]>,
    pub m: Vec<Metrics>,
}

pub struct Rollup<'a> {
    pub day: i64,
    pub pv_slot: [i64; NSLOTS],
    pub ev_slot: [i64; NSLOTS],
    /// .vis/.ses/.bnc/.dur only
    pub pre: [Metrics; NSLOTS + 1],
    pub suf: [Metrics; NSLOTS + 1],
    pub tables: [Table<'a>; NTABLES],
    pub has: [bool; NTABLES],
}

impl Default for Rollup<'_> {
    fn default() -> Self {
        Rollup {
            day: 0,
            pv_slot: [0; NSLOTS],
            ev_slot: [0; NSLOTS],
            pre: [Metrics::default(); NSLOTS + 1],
            suf: [Metrics::default(); NSLOTS + 1],
            tables: Default::default(),
            has: [false; NTABLES],
        }
    }
}

/// Sum of rollups of visitor-disjoint slices of one day (visitor shards): every count is additive, since
/// no visitor or session is in two inputs. Table keys come out sorted.
pub fn sum<'a>(rs: &[Rollup<'a>]) -> Result<Rollup<'a>> {
    let mut out = Rollup { day: rs.first().ok_or(Error::BadMessage)?.day, ..Default::default() };
    for r in rs {
        if r.day != out.day {
            return Err(Error::WrongSiteOrDay);
        }
        for k in 0..NSLOTS {
            out.pv_slot[k] += r.pv_slot[k];
            out.ev_slot[k] += r.ev_slot[k];
        }
        for k in 0..=NSLOTS {
            out.pre[k] += r.pre[k];
            out.suf[k] += r.suf[k];
        }
    }
    // tables: k-way merge of byte-sorted key lists (every table is built from a sorted dictionary)
    let mut at: Vec<usize> = alloc::vec![0; rs.len()];
    for t in 0..NTABLES {
        if !rs.iter().any(|r| r.has[t]) {
            continue;
        }
        out.has[t] = true;
        at.iter_mut().for_each(|x| *x = 0);
        let ins: Vec<&Table> = rs.iter().filter(|r| r.has[t]).map(|r| &r.tables[t]).collect();
        let o = &mut out.tables[t];
        loop {
            let mut min: Option<&'a [u8]> = None;
            for (i, tb) in ins.iter().enumerate() {
                if let Some(&k) = tb.keys.get(at[i]) {
                    if min.is_none_or(|m| k < m) {
                        min = Some(k);
                    }
                }
            }
            let Some(k) = min else { break };
            let mut m = Metrics::default();
            for (i, tb) in ins.iter().enumerate() {
                if tb.keys.get(at[i]) == Some(&k) {
                    m += tb.m[at[i]];
                    at[i] += 1;
                    if tb.keys.get(at[i]).is_some_and(|&n| n <= k) {
                        return Err(Error::BadEncoding); // keys must be strictly increasing
                    }
                }
            }
            o.keys.push(k);
            o.m.push(m);
        }
    }
    Ok(out)
}

pub fn table_index(name: &[u8]) -> Option<usize> {
    match name {
        b"entry_page" => Some(T_ENTRY),
        b"exit_page" => Some(T_EXIT),
        b"props" => None,
        _ => event::dim_index(name),
    }
}

fn slot_of(ts: i64, day0: i64) -> usize {
    (ts - day0).div_euclid(SLOT_US) as usize
}

pub fn build<'a>(d: &Day<'a>) -> Rollup<'a> {
    let mut r = Rollup { day: d.day, ..Default::default() };
    let day0 = d.day * event::DAY_US;
    let mut umin = [Metrics::default(); NSLOTS + 1];
    let mut umax = [Metrics::default(); NSLOTS + 1];
    for u in 0..d.nusers as usize {
        let (mut ulo, mut uhi) = (NSLOTS, 0);
        for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
            let (mut lo, mut hi) = (NSLOTS, 0);
            for row in d.sess_start[s] as usize..d.sess_start[s + 1] as usize {
                let sl = slot_of(d.ts[row], day0);
                if d.typ[row] == event::TYPE_PAGEVIEW {
                    r.pv_slot[sl] += 1;
                    lo = lo.min(sl);
                    hi = hi.max(sl);
                } else {
                    r.ev_slot[sl] += 1;
                }
            }
            if lo < NSLOTS {
                let b = (d.sess_pv[s] == 1) as i64;
                for (x, at) in [(&mut umin, lo), (&mut umax, hi)] {
                    x[at].ses += 1;
                    x[at].bnc += b;
                    x[at].dur += d.sess_dur[s];
                }
                ulo = ulo.min(lo);
                uhi = uhi.max(hi);
            }
        }
        if ulo < NSLOTS {
            umin[ulo].vis += 1;
            umax[uhi].vis += 1;
        }
    }
    for k in 0..NSLOTS {
        r.pre[k + 1] = r.pre[k] + umin[k];
    }
    for k in (1..=NSLOTS).rev() {
        r.suf[k - 1] = r.suf[k] + umax[k - 1];
    }
    let a = aggregate(d);
    for t in 0..NTABLES {
        r.tables[t] = build_table(d, t, &a);
    }
    r.has = [true; NTABLES];
    r
}

/// Per-visitor and per-session sums, so tables of per-visitor dimensions and of entry/exit pages
/// are built from visitors or sessions instead of rows (same numbers as the row loop).
struct Agg {
    /// per visitor: pageviews, events, sessions with a pageview, their bounces and duration
    u_pv: Vec<i64>,
    u_ev: Vec<i64>,
    u_ses: Vec<i64>,
    u_bnc: Vec<i64>,
    u_dur: Vec<i64>,
    /// per session: events (custom)
    s_ev: Vec<i64>,
}

fn aggregate(d: &Day) -> Agg {
    let (nu, ns) = (d.nusers as usize, d.nsess as usize);
    let mut a = Agg { u_pv: alloc::vec![0; nu], u_ev: alloc::vec![0; nu], u_ses: alloc::vec![0; nu], u_bnc: alloc::vec![0; nu], u_dur: alloc::vec![0; nu], s_ev: alloc::vec![0; ns] };
    for u in 0..nu {
        for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
            let rows = (d.sess_start[s + 1] - d.sess_start[s]) as i64;
            let pv = d.sess_pv[s] as i64;
            a.s_ev[s] = rows - pv;
            a.u_pv[u] += pv;
            a.u_ev[u] += rows - pv;
            if pv > 0 {
                a.u_ses[u] += 1;
                a.u_bnc[u] += (pv == 1) as i64;
                a.u_dur[u] += d.sess_dur[s];
            }
        }
    }
    a
}

fn build_table<'a>(d: &Day<'a>, t: usize, a: &Agg) -> Table<'a> {
    let dict = if t == T_ENTRY || t == T_EXIT { &d.dims[event::dim::PATH].dict } else { &d.dims[t].dict };
    let mut m = alloc::vec![Metrics::default(); dict.len()];
    if t == T_ENTRY || t == T_EXIT {
        // a session has one entry (exit) page: add whole sessions
        let codes = if t == T_ENTRY { &d.sess_entry } else { &d.sess_exit };
        let mut last_u = alloc::vec![u32::MAX; dict.len()];
        for u in 0..d.nusers as usize {
            for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
                let x = &mut m[codes[s] as usize];
                let pv = d.sess_pv[s] as i64;
                x.ev += a.s_ev[s];
                if pv > 0 {
                    x.pv += pv;
                    if last_u[codes[s] as usize] != u as u32 {
                        last_u[codes[s] as usize] = u as u32;
                        x.vis += 1;
                    }
                    x.ses += 1;
                    x.bnc += (pv == 1) as i64;
                    x.dur += d.sess_dur[s];
                }
            }
        }
    } else if d.dims[t].per_user {
        for u in 0..d.nusers as usize {
            let x = &mut m[d.dims[t].codes[u] as usize];
            x.ev += a.u_ev[u];
            if a.u_pv[u] > 0 {
                x.pv += a.u_pv[u];
                x.vis += 1;
                x.ses += a.u_ses[u];
                x.bnc += a.u_bnc[u];
                x.dur += a.u_dur[u];
            }
        }
    } else {
        let mut last_u = alloc::vec![u32::MAX; dict.len()];
        let mut last_s = alloc::vec![u32::MAX; dict.len()];
        let codes = &d.dims[t].codes;
        for u in 0..d.nusers as usize {
            for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
                for row in d.sess_start[s] as usize..d.sess_start[s + 1] as usize {
                    let c = codes[row] as usize;
                    let x = &mut m[c];
                    if d.typ[row] == event::TYPE_PAGEVIEW {
                        x.pv += 1;
                        if last_u[c] != u as u32 {
                            last_u[c] = u as u32;
                            x.vis += 1;
                        }
                        if last_s[c] != s as u32 {
                            last_s[c] = s as u32;
                            x.ses += 1;
                            x.bnc += (d.sess_pv[s] == 1) as i64;
                            x.dur += d.sess_dur[s];
                        }
                    } else {
                        x.ev += 1;
                    }
                }
            }
        }
    }
    let mut out = Table::default();
    for (c, x) in m.iter().enumerate() {
        if x.pv + x.ev > 0 {
            out.keys.push(dict[c]);
            out.m.push(*x);
        }
    }
    out
}

fn put_m(b: &mut Vec<u8>, x: &Metrics, all: bool) {
    if all {
        enc::put_uvarint(b, x.pv as u64);
        enc::put_uvarint(b, x.ev as u64);
    }
    enc::put_uvarint(b, x.vis as u64);
    enc::put_uvarint(b, x.ses as u64);
    enc::put_uvarint(b, x.bnc as u64);
    enc::put_uvarint(b, x.dur as u64);
}

fn get_m(b: &[u8], p: &mut usize, all: bool) -> Result<Metrics> {
    let mut x = Metrics::default();
    if all {
        x.pv = enc::uvarint32(b, p)? as i64;
        x.ev = enc::uvarint32(b, p)? as i64;
    }
    x.vis = enc::uvarint32(b, p)? as i64;
    x.ses = enc::uvarint32(b, p)? as i64;
    x.bnc = enc::uvarint32(b, p)? as i64;
    let dur = enc::uvarint(b, p)?;
    if dur > 1 << 62 {
        return Err(Error::BadEncoding);
    }
    x.dur = dur as i64;
    Ok(x)
}

pub struct Encoded {
    pub blob: Vec<u8>,
    pub offs: [u32; NSECS + 1],
}

/// Sections behind a directory, so a reader fetches the slot tables plus only the tables it needs.
pub fn encode(r: &Rollup) -> Encoded {
    let mut b: Vec<u8> = alloc::vec![0; DIR_LEN];
    let mut offs = [0u32; NSECS + 1];
    offs[0] = b.len() as u32;
    enc::put_uvarint(&mut b, 2);
    enc::put_varint(&mut b, r.day);
    r.pv_slot.iter().chain(r.ev_slot.iter()).for_each(|&x| enc::put_uvarint(&mut b, x as u64));
    r.pre.iter().chain(r.suf.iter()).for_each(|x| put_m(&mut b, x, false));
    for (i, t) in r.tables.iter().enumerate() {
        offs[1 + i] = b.len() as u32;
        enc::put_uvarint(&mut b, t.keys.len() as u64);
        for (k, x) in t.keys.iter().zip(&t.m) {
            enc::put_str(&mut b, k);
            put_m(&mut b, x, true);
        }
    }
    offs[NSECS] = b.len() as u32;
    b[0..4].copy_from_slice(MAGIC);
    b[4..8].copy_from_slice(&(NSECS as u32).to_le_bytes());
    for (i, o) in offs.iter().enumerate() {
        b[8 + 4 * i..12 + 4 * i].copy_from_slice(&o.to_le_bytes());
    }
    Encoded { blob: b, offs }
}

pub fn split(blob: &[u8]) -> Result<[Option<&[u8]>; NSECS]> {
    day::split_dir::<NSECS>(blob, MAGIC)
}

/// Decodes the sections present (section 0 is required) into r, reusing its table buffers.
pub fn decode_into<'a>(r: &mut Rollup<'a>, secs: &[Option<&'a [u8]>; NSECS]) -> Result<()> {
    r.has = [false; NTABLES];
    for t in r.tables.iter_mut() {
        t.keys.clear();
        t.m.clear();
    }
    let b = secs[0].ok_or(Error::BadEncoding)?;
    let mut p = 0;
    if enc::uvarint(b, &mut p)? != 2 {
        return Err(Error::BadEncoding);
    }
    r.day = enc::varint(b, &mut p)?;
    for x in r.pv_slot.iter_mut().chain(r.ev_slot.iter_mut()) {
        *x = enc::uvarint32(b, &mut p)? as i64;
    }
    for x in r.pre.iter_mut().chain(r.suf.iter_mut()) {
        *x = get_m(b, &mut p, false)?;
    }
    if p != b.len() {
        return Err(Error::BadEncoding);
    }
    for (i, t) in r.tables.iter_mut().enumerate() {
        let Some(tb) = secs[1 + i] else { continue };
        let mut q = 0;
        let n = enc::uvarint32(tb, &mut q)? as usize;
        if n > tb.len() {
            return Err(Error::BadEncoding);
        }
        t.keys.reserve(n);
        t.m.reserve(n);
        for _ in 0..n {
            t.keys.push(enc::str(tb, &mut q)?);
            t.m.push(get_m(tb, &mut q, true)?);
        }
        if q != tb.len() {
            return Err(Error::BadEncoding);
        }
        r.has[i] = true;
    }
    Ok(())
}
