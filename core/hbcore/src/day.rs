//! A (site, UTC day) of events as columns: rows sorted by (visitor, ts), sessions derived (30-minute
//! gap; visitor ids rotate daily, so no session crosses midnight), one sorted dictionary per dimension
//! ("" is always code 0), bit-packed codes, stored per visitor when constant per visitor (os, browser,
//! ... are functions of the UA, which is in the visitor hash). No zstd. The blob is one byte string
//! with a column directory up front, so a reader can fetch exactly the columns a query needs.
//!
//! A `Day` owns its decoded vectors and can be decoded into again (`decode_into`), so a query over
//! many days reuses one set of buffers instead of allocating per day.
use crate::enc;
use crate::event::{self, Event, NDIMS};
use crate::merge::FULL_HI;
use crate::sha256::Sha256;
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use hashbrown::HashMap;

pub const C_HEADER: usize = 0;
pub const C_TS: usize = 1;
pub const C_TYP: usize = 2;
pub const C_USER_ROWS: usize = 3;
pub const C_USER_IDS: usize = 4;
pub const C_USER_SESS: usize = 5;
pub const C_SESS_ROWS: usize = 6;
pub const C_SESS_PV: usize = 7;
pub const C_SESS_DUR: usize = 8;
pub const C_SESS_ENTRY: usize = 9;
pub const C_SESS_EXIT: usize = 10;
pub const C_DIM0: usize = 11;
pub const NCOLS: usize = C_DIM0 + 2 * NDIMS;
pub const MAGIC: &[u8; 4] = b"HBD1";
pub const DIR_LEN: usize = 8 + 4 * (NCOLS + 1);

pub type Cols<'a> = [Option<&'a [u8]>; NCOLS];

pub const fn dict_col(d: usize) -> usize {
    C_DIM0 + 2 * d
}
pub const fn codes_col(d: usize) -> usize {
    C_DIM0 + 2 * d + 1
}

#[derive(Default, Clone)]
pub struct DimData<'a> {
    pub dict: Vec<&'a [u8]>,
    pub dict_n: u32,
    pub per_user: bool,
    pub width: u8,
    /// per row, or per user if per_user
    pub codes: Vec<u32>,
}

pub struct Day<'a> {
    pub site: &'a [u8],
    pub day: i64,
    pub n: u32,
    pub nusers: u32,
    pub nsess: u32,
    pub ts: Vec<i64>,
    pub typ: Vec<u8>,
    /// nusers+1 row offsets
    pub user_start: Vec<u32>,
    /// 16 bytes per visitor; made up from their positions (`numbered`) if the stored day forgot them
    pub user_ids: Cow<'a, [u8]>,
    /// nusers+1 session offsets
    pub user_sess: Vec<u32>,
    /// nsess+1 row offsets
    pub sess_start: Vec<u32>,
    pub sess_pv: Vec<u32>,
    pub sess_dur: Vec<i64>,
    /// path code of the first pageview ("" = 0 if none)
    pub sess_entry: Vec<u32>,
    pub sess_exit: Vec<u32>,
    pub dims: [DimData<'a>; NDIMS],
    pub has: [bool; NCOLS],
}

impl Default for Day<'_> {
    fn default() -> Self {
        Day {
            site: b"",
            day: 0,
            n: 0,
            nusers: 0,
            nsess: 0,
            ts: Vec::new(),
            typ: Vec::new(),
            user_start: Vec::new(),
            user_ids: Cow::Borrowed(b""),
            user_sess: Vec::new(),
            sess_start: Vec::new(),
            sess_pv: Vec::new(),
            sess_dur: Vec::new(),
            sess_entry: Vec::new(),
            sess_exit: Vec::new(),
            dims: Default::default(),
            has: [false; NCOLS],
        }
    }
}

/// An empty list with the memory of a used one. What was in it is gone, so it may hold what lives shorter or longer.
pub(crate) fn emptied<'b>(mut v: Vec<&[u8]>) -> Vec<&'b [u8]> {
    v.clear();
    v.into_iter().map(|_| &b""[..]).collect()
}

impl<'a> Day<'a> {
    /// This day's memory for another one: `decode_into` clears the rest.
    pub fn emptied<'b>(self) -> Day<'b> {
        let Day { site: _, day, n, nusers, nsess, ts, typ, user_start, user_ids: _, user_sess, sess_start, sess_pv, sess_dur, sess_entry, sess_exit, dims, has } = self;
        let dims = dims.map(|d| DimData { dict: emptied(d.dict), dict_n: 0, per_user: false, width: 0, codes: d.codes });
        Day { site: b"", day, n, nusers, nsess, ts, typ, user_start, user_ids: Cow::Borrowed(b""), user_sess, sess_start, sess_pv, sess_dur, sess_entry, sess_exit, dims, has }
    }

    #[inline]
    pub fn code(&self, dim: usize, row: usize, user: usize) -> u32 {
        let dd = &self.dims[dim];
        if dd.per_user {
            dd.codes[user]
        } else {
            dd.codes[row]
        }
    }

    pub fn user_id(&self, u: usize) -> [u8; 16] {
        self.user_ids[16 * u..16 * u + 16].try_into().unwrap()
    }
}

/// Builds a day from events (any order). Ties on (visitor, ts) keep input order: existing rows first,
/// then new ones, as the log's LSN order would.
pub fn build<'a>(site: &'a [u8], day: i64, evs: &[Event<'a>]) -> Result<Day<'a>> {
    let mut d = Day { site, day, ..Default::default() };
    let n = evs.len();
    if evs.iter().any(|e| e.site != site || event::day_of(e.ts) != day) {
        return Err(Error::WrongSiteOrDay);
    }
    let mut idx: Vec<u32> = (0..n as u32).collect();
    idx.sort_unstable_by(|&x, &y| {
        let (a, b) = (&evs[x as usize], &evs[y as usize]);
        a.user.cmp(&b.user).then(a.ts.cmp(&b.ts)).then(x.cmp(&y))
    });
    d.n = n as u32;
    d.ts = idx.iter().map(|&s| evs[s as usize].ts).collect();
    d.typ = idx.iter().map(|&s| evs[s as usize].typ).collect();
    let mut uids = Vec::new();
    for r in 0..n {
        if r == 0 || evs[idx[r] as usize].user != evs[idx[r - 1] as usize].user {
            d.user_start.push(r as u32);
            uids.extend_from_slice(&evs[idx[r] as usize].user);
        }
    }
    d.user_start.push(n as u32);
    d.nusers = (uids.len() / 16) as u32;
    d.user_ids = Cow::Owned(uids);
    derive_sessions(&mut d);
    // dictionaries and codes
    let mut m: HashMap<&'a [u8], u32> = HashMap::new();
    for dim in 0..NDIMS {
        m.clear();
        m.insert(b"", 0);
        let mut prev: &[u8] = b"";
        for e in evs {
            let s = e.strs[dim];
            if s != prev {
                m.insert(s, 0);
                prev = s;
            }
        }
        let mut dict: Vec<&'a [u8]> = m.keys().copied().collect();
        dict.sort_unstable();
        for (c, s) in dict.iter().enumerate() {
            *m.get_mut(s).unwrap() = c as u32;
        }
        let mut prev: (&[u8], u32) = (b"", 0);
        let codes: Vec<u32> = idx
            .iter()
            .map(|&s| {
                let v = evs[s as usize].strs[dim];
                if v != prev.0 {
                    prev = (v, m[v]);
                }
                prev.1
            })
            .collect();
        set_dim(&mut d, dim, dict, codes);
    }
    session_facts(&mut d);
    d.has = [true; NCOLS];
    Ok(d)
}

/// Sessions from rows sorted by (visitor, ts): a new session at each visitor and after a gap of more
/// than 30 minutes. Needs ts, user_start and nusers.
pub(crate) fn derive_sessions(d: &mut Day) {
    let n = d.n as usize;
    d.user_sess.clear();
    d.user_sess.reserve(d.nusers as usize + 1);
    d.sess_start.clear();
    d.sess_start.reserve(d.nusers as usize + 1);
    for u in 0..d.nusers as usize {
        d.user_sess.push(d.sess_start.len() as u32);
        for r in d.user_start[u] as usize..d.user_start[u + 1] as usize {
            if r == d.user_start[u] as usize || d.ts[r] - d.ts[r - 1] > event::GAP_US {
                d.sess_start.push(r as u32);
            }
        }
    }
    d.user_sess.push(d.sess_start.len() as u32);
    d.sess_start.push(n as u32);
    d.nsess = (d.sess_start.len() - 1) as u32;
}

/// One dimension from its sorted dictionary and per-row codes: stored per visitor when it is constant
/// for every visitor of the day.
pub(crate) fn set_dim<'a>(d: &mut Day<'a>, dim: usize, dict: Vec<&'a [u8]>, codes: Vec<u32>) {
    let per_user = (0..d.nusers as usize).all(|u| {
        let (r0, r1) = (d.user_start[u] as usize, d.user_start[u + 1] as usize);
        codes[r0 + 1..r1].iter().all(|&c| c == codes[r0])
    });
    let codes = if per_user { (0..d.nusers as usize).map(|u| codes[d.user_start[u] as usize]).collect() } else { codes };
    d.dims[dim] = DimData { dict_n: dict.len() as u32, width: enc::width_for(dict.len()), per_user, codes, dict };
}

/// Pageviews, duration, entry and exit page per session (entry/exit need the path dimension).
pub(crate) fn session_facts(d: &mut Day) {
    let ns = d.nsess as usize;
    let with_path = !d.dims[event::dim::PATH].dict.is_empty();
    d.sess_pv = alloc::vec![0; ns];
    d.sess_dur = alloc::vec![0; ns];
    d.sess_entry = alloc::vec![0; if with_path { ns } else { 0 }];
    d.sess_exit = alloc::vec![0; if with_path { ns } else { 0 }];
    for u in 0..d.nusers as usize {
        for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
            let (r0, r1) = (d.sess_start[s] as usize, d.sess_start[s + 1] as usize);
            d.sess_dur[s] = d.ts[r1 - 1] - d.ts[r0];
            for r in r0..r1 {
                if d.typ[r] == event::TYPE_PAGEVIEW {
                    if with_path {
                        let c = d.code(event::dim::PATH, r, u);
                        if d.sess_pv[s] == 0 {
                            d.sess_entry[s] = c;
                        }
                        d.sess_exit[s] = c;
                    }
                    d.sess_pv[s] += 1;
                }
            }
        }
    }
}

pub struct Encoded {
    pub blob: Vec<u8>,
    pub offs: [u32; NCOLS + 1],
}

/// Encodes the day; columns are written one after another straight into the blob.
pub fn encode(d: &Day) -> Encoded {
    let mut b: Vec<u8> = Vec::with_capacity(DIR_LEN + 16 * d.n as usize + 32);
    b.resize(DIR_LEN, 0);
    let mut offs = [0u32; NCOLS + 1];
    let nu = d.nusers as usize;
    for (ci, off) in offs.iter_mut().enumerate().take(NCOLS) {
        *off = b.len() as u32;
        match ci {
            C_HEADER => {
                enc::put_uvarint(&mut b, 1);
                enc::put_str(&mut b, d.site);
                enc::put_varint(&mut b, d.day);
                enc::put_uvarint(&mut b, d.n as u64);
                enc::put_uvarint(&mut b, d.nusers as u64);
                enc::put_uvarint(&mut b, d.nsess as u64);
                for dd in &d.dims {
                    b.push(dd.per_user as u8);
                    b.push(dd.width);
                    enc::put_uvarint(&mut b, dd.dict_n as u64);
                }
            }
            C_TS => {
                let day0 = d.day * event::DAY_US;
                for u in 0..nu {
                    let r0 = d.user_start[u] as usize;
                    for r in r0..d.user_start[u + 1] as usize {
                        let delta = if r == r0 { d.ts[r] - day0 } else { d.ts[r] - d.ts[r - 1] };
                        enc::put_uvarint(&mut b, delta as u64);
                    }
                }
            }
            C_TYP => {
                let t32: Vec<u32> = d.typ.iter().map(|&t| t as u32).collect();
                enc::pack(&mut b, &t32, 1);
            }
            C_USER_ROWS => (0..nu).for_each(|u| enc::put_uvarint(&mut b, (d.user_start[u + 1] - d.user_start[u]) as u64)),
            C_USER_IDS => b.extend_from_slice(&d.user_ids[..16 * nu]),
            C_USER_SESS => (0..nu).for_each(|u| enc::put_uvarint(&mut b, (d.user_sess[u + 1] - d.user_sess[u]) as u64)),
            C_SESS_ROWS => (0..d.nsess as usize).for_each(|s| enc::put_uvarint(&mut b, (d.sess_start[s + 1] - d.sess_start[s]) as u64)),
            C_SESS_PV => d.sess_pv.iter().for_each(|&x| enc::put_uvarint(&mut b, x as u64)),
            C_SESS_DUR => d.sess_dur.iter().for_each(|&x| enc::put_uvarint(&mut b, x as u64)),
            C_SESS_ENTRY => enc::pack(&mut b, &d.sess_entry, d.dims[event::dim::PATH].width),
            C_SESS_EXIT => enc::pack(&mut b, &d.sess_exit, d.dims[event::dim::PATH].width),
            _ => {
                let dim = (ci - C_DIM0) / 2;
                let dd = &d.dims[dim];
                if ci == dict_col(dim) {
                    dd.dict.iter().for_each(|s| enc::put_str(&mut b, s));
                } else {
                    enc::pack(&mut b, &dd.codes, dd.width);
                }
            }
        }
    }
    offs[NCOLS] = b.len() as u32;
    b[0..4].copy_from_slice(MAGIC);
    b[4..8].copy_from_slice(&(NCOLS as u32).to_le_bytes());
    for (i, o) in offs.iter().enumerate() {
        b[8 + 4 * i..12 + 4 * i].copy_from_slice(&o.to_le_bytes());
    }
    Encoded { blob: b, offs }
}

/// Splits a whole blob (column directory) into its pieces; shared by HBD1 and HBR2.
pub fn split_dir<'a, const N: usize>(blob: &'a [u8], magic: &[u8; 4]) -> Result<[Option<&'a [u8]>; N]> {
    let dir_len = 8 + 4 * (N + 1);
    if blob.len() < dir_len || &blob[0..4] != magic || u32::from_le_bytes(blob[4..8].try_into().unwrap()) != N as u32 {
        return Err(Error::BadEncoding);
    }
    let rd = |i: usize| u32::from_le_bytes(blob[8 + 4 * i..12 + 4 * i].try_into().unwrap()) as usize;
    let mut out = [None; N];
    let mut prev = dir_len;
    for (i, o) in out.iter_mut().enumerate() {
        let (o0, o1) = (rd(i), rd(i + 1));
        if o0 != prev || o1 < o0 || o1 > blob.len() {
            return Err(Error::BadEncoding);
        }
        *o = Some(&blob[o0..o1]);
        prev = o1;
    }
    Ok(out)
}

pub fn split_blob(blob: &[u8]) -> Result<Cols<'_>> {
    split_dir::<NCOLS>(blob, MAGIC)
}

fn uvarints(out: &mut Vec<u32>, b: &[u8], n: usize) -> Result<()> {
    out.clear();
    out.reserve(n.min(b.len())); // every value is at least one byte
    let mut p = 0;
    for _ in 0..n {
        out.push(enc::uvarint32(b, &mut p)?);
    }
    if p != b.len() {
        return Err(Error::BadEncoding);
    }
    Ok(())
}

/// counts -> counts.len()+1 offsets summing to total, in place; every count must be > 0.
fn offsets_from(v: &mut Vec<u32>, total: u32) -> Result<()> {
    let mut acc: u64 = 0;
    for c in v.iter_mut() {
        let x = *c;
        *c = acc as u32;
        if x == 0 {
            return Err(Error::BadEncoding);
        }
        acc += x as u64;
        if acc > total as u64 {
            return Err(Error::BadEncoding);
        }
    }
    if acc != total as u64 {
        return Err(Error::BadEncoding);
    }
    v.push(total);
    Ok(())
}

impl<'a> Day<'a> {
    /// Decodes the columns that are present (header and user_rows are required) into this day's
    /// buffers. Checks every length, offset and code against the header, so a damaged or hostile
    /// blob gives an error, never a panic.
    pub fn decode_into(&mut self, cols: &Cols<'a>) -> Result<()> {
        let d = self;
        d.has = [false; NCOLS];
        for v in [&mut d.user_start, &mut d.user_sess, &mut d.sess_start, &mut d.sess_pv, &mut d.sess_entry, &mut d.sess_exit] {
            v.clear();
        }
        d.ts.clear();
        d.typ.clear();
        d.sess_dur.clear();
        d.user_ids = Cow::Borrowed(b"");
        for dd in d.dims.iter_mut() {
            dd.dict.clear();
            dd.codes.clear();
        }
        let h = cols[C_HEADER].ok_or(Error::BadEncoding)?;
        let mut p = 0;
        if enc::uvarint(h, &mut p)? != 1 {
            return Err(Error::BadEncoding);
        }
        d.site = enc::str(h, &mut p)?;
        d.day = enc::varint(h, &mut p)?;
        d.n = enc::uvarint32(h, &mut p)?;
        d.nusers = enc::uvarint32(h, &mut p)?;
        d.nsess = enc::uvarint32(h, &mut p)?;
        if d.nusers > d.n || d.nsess > d.n || d.nsess < d.nusers || (d.n > 0 && d.nusers == 0) {
            return Err(Error::BadEncoding);
        }
        for dd in d.dims.iter_mut() {
            if h.len() - p < 2 || h[p] > 1 {
                return Err(Error::BadEncoding);
            }
            dd.per_user = h[p] == 1;
            dd.width = h[p + 1];
            p += 2;
            dd.dict_n = enc::uvarint32(h, &mut p)?;
            if dd.dict_n == 0 || dd.width != enc::width_for(dd.dict_n as usize) {
                return Err(Error::BadEncoding);
            }
        }
        if p != h.len() {
            return Err(Error::BadEncoding);
        }
        d.has[C_HEADER] = true;
        let (n, nu, ns) = (d.n as usize, d.nusers as usize, d.nsess as usize);
        let ur = cols[C_USER_ROWS].ok_or(Error::BadEncoding)?;
        uvarints(&mut d.user_start, ur, nu)?;
        offsets_from(&mut d.user_start, d.n)?;
        d.has[C_USER_ROWS] = true;
        if let Some(b) = cols[C_TS] {
            d.ts.reserve(n.min(b.len()));
            let mut q = 0;
            let day0 = d.day.wrapping_mul(event::DAY_US);
            for u in 0..nu {
                let r0 = d.user_start[u] as usize;
                for r in r0..d.user_start[u + 1] as usize {
                    let delta = enc::uvarint(b, &mut q)?;
                    if delta >= event::DAY_US as u64 {
                        return Err(Error::BadEncoding);
                    }
                    let prev = if r == r0 { day0 } else { d.ts[r - 1] };
                    let t = prev.wrapping_add(delta as i64);
                    if t >= day0.wrapping_add(event::DAY_US) {
                        return Err(Error::BadEncoding);
                    }
                    d.ts.push(t);
                }
            }
            if q != b.len() {
                return Err(Error::BadEncoding);
            }
            d.has[C_TS] = true;
        }
        if let Some(b) = cols[C_TYP] {
            if b.len() != enc::packed_len(n, 1) {
                return Err(Error::BadEncoding);
            }
            d.typ.extend((0..n).map(|i| (b[i >> 3] >> (i & 7)) & 1));
            d.has[C_TYP] = true;
        }
        if let Some(b) = cols[C_USER_IDS] {
            d.user_ids = if b.len() == 16 * nu { Cow::Borrowed(b) } else { Cow::Owned(numbered(d.site, d.day, nu, b)?) };
            d.has[C_USER_IDS] = true;
        }
        if let Some(b) = cols[C_USER_SESS] {
            uvarints(&mut d.user_sess, b, nu)?;
            offsets_from(&mut d.user_sess, d.nsess)?;
            d.has[C_USER_SESS] = true;
        }
        if let Some(b) = cols[C_SESS_ROWS] {
            if !d.has[C_USER_SESS] {
                return Err(Error::BadEncoding);
            }
            uvarints(&mut d.sess_start, b, ns)?;
            offsets_from(&mut d.sess_start, d.n)?;
            // sessions must nest inside visitors
            if (0..nu + 1).any(|u| d.sess_start[d.user_sess[u] as usize] != d.user_start[u]) {
                return Err(Error::BadEncoding);
            }
            d.has[C_SESS_ROWS] = true;
        }
        if let Some(b) = cols[C_SESS_PV] {
            uvarints(&mut d.sess_pv, b, ns)?;
            d.has[C_SESS_PV] = true;
        }
        if let Some(b) = cols[C_SESS_DUR] {
            d.sess_dur.reserve(ns.min(b.len()));
            let mut q = 0;
            for _ in 0..ns {
                let v = enc::uvarint(b, &mut q)?;
                if v >= event::DAY_US as u64 {
                    return Err(Error::BadEncoding);
                }
                d.sess_dur.push(v as i64);
            }
            if q != b.len() {
                return Err(Error::BadEncoding);
            }
            d.has[C_SESS_DUR] = true;
        }
        let (pw, pn) = (d.dims[event::dim::PATH].width, d.dims[event::dim::PATH].dict_n);
        for ci in [C_SESS_ENTRY, C_SESS_EXIT] {
            if let Some(b) = cols[ci] {
                if b.len() != enc::packed_len(ns, pw as usize) {
                    return Err(Error::BadEncoding);
                }
                let out = if ci == C_SESS_ENTRY { &mut d.sess_entry } else { &mut d.sess_exit };
                out.resize(ns, 0);
                enc::unpack(out, b, pw)?;
                if out.iter().any(|&c| c >= pn) {
                    return Err(Error::BadEncoding);
                }
                d.has[ci] = true;
            }
        }
        for (dim, dd) in d.dims.iter_mut().enumerate() {
            if let Some(b) = cols[dict_col(dim)] {
                let mut q = 0;
                // dict_n is checked against the column below, so a hostile header cannot reserve
                dd.dict.reserve((dd.dict_n as usize).min(b.len()));
                for _ in 0..dd.dict_n {
                    dd.dict.push(enc::str(b, &mut q)?);
                }
                if q != b.len() {
                    return Err(Error::BadEncoding);
                }
                d.has[dict_col(dim)] = true;
            }
            if let Some(b) = cols[codes_col(dim)] {
                let len = if dd.per_user { nu } else { n };
                if dd.width > 32 || b.len() != enc::packed_len(len, dd.width as usize) {
                    return Err(Error::BadEncoding);
                }
                dd.codes.resize(len, 0);
                enc::unpack(&mut dd.codes, b, dd.width)?;
                if dd.codes.iter().any(|&c| c >= dd.dict_n) {
                    return Err(Error::BadEncoding);
                }
                d.has[codes_col(dim)] = true;
            }
        }
        Ok(())
    }

    /// The events of a fully decoded day, in row order (for recompaction with late events).
    pub fn to_events(&self, out: &mut Vec<Event<'a>>) -> Result<()> {
        if self.has.iter().any(|&x| !x) {
            return Err(Error::BadEncoding);
        }
        out.reserve(self.n as usize);
        for u in 0..self.nusers as usize {
            let user = self.user_id(u);
            for r in self.user_start[u] as usize..self.user_start[u + 1] as usize {
                out.push(Event {
                    typ: self.typ[r],
                    site: self.site,
                    ts: self.ts[r],
                    user,
                    strs: core::array::from_fn(|dim| self.dims[dim].dict[self.code(dim, r, u) as usize]),
                });
            }
        }
        Ok(())
    }
}

/// The visitor column of a day that forgot its ids: the range [lo, hi) they were in. Never 16 bytes long, as an id is.
pub fn forgotten(lo: u32, hi: u64) -> Vec<u8> {
    let mut b = Vec::new();
    enc::put_uvarint(&mut b, lo as u64);
    if hi != FULL_HI {
        enc::put_uvarint(&mut b, hi);
    }
    b
}

/// Ids for a day that forgot them, from each visitor's position: spread evenly over the range, so that the day can be
/// merged and split like any other. The first 8 bytes are unique among all days of a site:
///   place in the range u32 | day u32 | hash of the site u32 | position u32     (big-endian)
fn numbered(site: &[u8], day: i64, nu: usize, range: &[u8]) -> Result<Vec<u8>> {
    let mut p = 0;
    let lo = enc::uvarint32(range, &mut p)? as u64;
    let hi = if p == range.len() { FULL_HI } else { enc::uvarint(range, &mut p)? };
    if p != range.len() || hi > FULL_HI || lo >= hi || nu as u64 > hi - lo {
        return Err(Error::BadEncoding);
    }
    let mut h = Sha256::new();
    h.update(site);
    let site = h.finish();
    let mut ids = Vec::with_capacity(16 * nu);
    for u in 0..nu as u64 {
        ids.extend_from_slice(&((lo + u * (hi - lo) / nu as u64) as u32).to_be_bytes());
        ids.extend_from_slice(&(day as u32).to_be_bytes());
        ids.extend_from_slice(&site[..4]);
        ids.extend_from_slice(&(u as u32).to_be_bytes());
    }
    Ok(ids)
}

pub fn decode<'a>(cols: &Cols<'a>) -> Result<Day<'a>> {
    let mut d = Day::default();
    d.decode_into(cols)?;
    Ok(d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::{Event, DAY_US, GAP_US, TYPE_PAGEVIEW};

    /// A pageview exactly one gap after the previous one continues the session (only a longer one cuts).
    #[test]
    fn session_gap_is_exclusive() {
        let day = 20_000;
        let t0 = day * DAY_US + 3_600_000_000;
        let ev = |ts| Event { typ: TYPE_PAGEVIEW, site: b"s", ts, user: [7; 16], strs: [b""; crate::event::NDIMS] };
        let d = build(b"s", day, &[ev(t0), ev(t0 + GAP_US), ev(t0 + 2 * GAP_US + 1)]).unwrap();
        assert_eq!((d.nusers, d.nsess), (1, 2));
        assert_eq!(d.sess_pv[0], 2);
    }
}
