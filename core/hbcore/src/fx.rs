//! FX: per-value filter blocks, the pair rollups of a sealed segment.
//!
//! A dashboard view with one `eq` filter (country = DE, path = /x, ...) asks for totals, a day series and
//! ten top lists under that filter. On a sealed (visitor-disjoint) slice of a day all of these are sums
//! over the pair (filter dimension F, group dimension G), so they are precomputed at seal time:
//!   for every FX dimension F and every value a of F, one block with
//!     - a's own metrics (= F's rollup table row; the totals and the series under F = a);
//!     - for every other FX dimension G, the list (b, metrics of rows with F = a and G = b).
//! Every metric is kept for the whole UTC day and for its two pieces split at slot k (the local midnight
//! of the site's time zone), so local-day buckets and the partial first/last days of a range need no raw
//! data either. Visitors and sessions are counted as the scan path counts them (distinct, with a
//! matching pageview; bounces and duration of whole sessions), so blocks of visitor-disjoint shards add
//! up exactly, like the rollup tables.
//!
//! Stored as two chunks of the segment, both raw at the chunk level:
//!   FXDIR  uvarint 1 | uvarint k | per F: uvarint nvals, per value (bytewise sorted): str value, uvarint len
//!   FXDAT  the blocks in directory order, each a stored chunk of its own (codec.rs, LZ4)
//! so a reader fetches only the one block of the filter value: the storage side reads the directory and
//! returns the block (`lookup` in src/core/fx.ts), one request for any number of days.
//! Block payload: own PM | per G != F in FXDIMS order: uvarint n, n x (str key, PM), keys strictly increasing.
//! PM: pv ev vis ses bnc dur (uvarints) | tag (0: all in piece 0, 1: all in piece 1, 2: both, then p0, p1).
use crate::codec;
use crate::day::Day;
use crate::enc;
use crate::event::{self, dim, DAY_US};
use crate::rollup::{Metrics, NSLOTS, SLOT_US, T_ENTRY, T_EXIT};
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use hashbrown::HashMap;

pub const NFX: usize = 10;
/// The rollup table index of every FX dimension: the dashboard's lists.
pub const FXT: [usize; NFX] = [dim::PATH, T_ENTRY, T_EXIT, dim::REF_HOST, dim::COUNTRY, dim::BROWSER, dim::OS, dim::DEVICE, dim::UTM_SOURCE, dim::EVENT_NAME];
const VERSION: u64 = 1;
/// Dictionary codes are packed into a 64-bit pair key, 25 bits each.
const CODE_BITS: u32 = 25;

pub fn fx_index(table: usize) -> Option<usize> {
    FXT.iter().position(|&t| t == table)
}

/// Metrics of the whole day and of its pieces [0, k) and [k, 96) (slots).
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct PM {
    pub w: Metrics,
    pub p: [Metrics; 2],
}

impl core::ops::AddAssign for PM {
    fn add_assign(&mut self, y: PM) {
        self.w += y.w;
        self.p[0] += y.p[0];
        self.p[1] += y.p[1];
    }
}

#[derive(Default, Clone)]
pub struct Block<'a> {
    pub own: PM,
    /// per FX dimension G (empty at F's own index): (key, metrics), keys strictly increasing
    pub lists: [Vec<(&'a [u8], PM)>; NFX],
}

pub struct Fx<'a> {
    pub k: u32,
    /// per F: (value, block), values strictly increasing
    pub dims: [Vec<(&'a [u8], Block<'a>)>; NFX],
}

#[derive(Clone, Copy)]
struct Acc {
    pm: PM,
    lu: [u32; 3],
    ls: [u32; 3],
}

#[inline]
fn bump(m: &mut Metrics, lu: &mut u32, ls: &mut u32, pv: bool, u: u32, s: u32, bounce: bool, dur: i64) {
    if pv {
        m.pv += 1;
        if *lu != u {
            *lu = u;
            m.vis += 1;
        }
        if *ls != s {
            *ls = s;
            m.ses += 1;
            m.bnc += bounce as i64;
            m.dur += dur;
        }
    } else {
        m.ev += 1;
    }
}

/// The FX blocks of a fully built day (a sealed shard), split at slot k (0 = no split). None if a
/// dictionary is too large for the pair keys (never for shards of <= 2^25 events).
pub fn build<'a>(d: &Day<'a>, k: u32) -> Option<Fx<'a>> {
    let k = if (k as usize) < NSLOTS { k } else { 0 };
    let dict = |j: usize| -> &[&'a [u8]] {
        let t = FXT[j];
        if t == T_ENTRY || t == T_EXIT {
            &d.dims[dim::PATH].dict
        } else {
            &d.dims[t].dict
        }
    };
    if (0..NFX).any(|j| dict(j).len() >= 1 << CODE_BITS) || d.sess_entry.len() != d.nsess as usize || d.sess_exit.len() != d.nsess as usize {
        return None;
    }
    let mut pairs: Vec<(usize, usize)> = Vec::with_capacity(NFX * (NFX + 1) / 2);
    for i in 0..NFX {
        for j in i..NFX {
            pairs.push((i, j));
        }
    }
    let day0 = d.day * DAY_US;
    let mut idx: HashMap<u64, u32> = HashMap::new();
    let mut accs: Vec<Acc> = Vec::new();
    let mut keys: Vec<u64> = Vec::new();
    let mut last: Vec<(u64, u32)> = alloc::vec![(u64::MAX, 0); pairs.len()];
    let mut c = [0u32; NFX];
    let init = Acc { pm: PM::default(), lu: [u32::MAX; 3], ls: [u32::MAX; 3] };
    for u in 0..d.nusers as usize {
        for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
            let bounce = d.sess_pv[s] == 1;
            let dur = d.sess_dur[s];
            for r in d.sess_start[s] as usize..d.sess_start[s + 1] as usize {
                for (j, &t) in FXT.iter().enumerate() {
                    c[j] = match t {
                        T_ENTRY => d.sess_entry[s],
                        T_EXIT => d.sess_exit[s],
                        _ => d.code(t, r, u),
                    };
                }
                let piece = ((d.ts[r] - day0) / SLOT_US >= k as i64) as usize;
                let pv = d.typ[r] == event::TYPE_PAGEVIEW;
                let (uu, ss) = (u as u32, s as u32);
                for (pi, &(i, j)) in pairs.iter().enumerate() {
                    let key = (pi as u64) << (2 * CODE_BITS) | (c[i] as u64) << CODE_BITS | c[j] as u64;
                    let x = if last[pi].0 == key {
                        last[pi].1
                    } else {
                        let n = accs.len() as u32;
                        let x = *idx.entry(key).or_insert(n);
                        if x == n {
                            accs.push(init);
                            keys.push(key);
                        }
                        last[pi] = (key, x);
                        x
                    };
                    let a = &mut accs[x as usize];
                    bump(&mut a.pm.w, &mut a.lu[0], &mut a.ls[0], pv, uu, ss, bounce, dur);
                    bump(&mut a.pm.p[piece], &mut a.lu[1 + piece], &mut a.ls[1 + piece], pv, uu, ss, bounce, dur);
                }
            }
        }
    }
    // (F value code, G, G value code, metrics) per F
    let mask = (1u64 << CODE_BITS) - 1;
    let mut per: [Vec<(u32, u8, u32, PM)>; NFX] = Default::default();
    for (x, &key) in keys.iter().enumerate() {
        let (i, j) = pairs[(key >> (2 * CODE_BITS)) as usize];
        let (ci, cj) = (((key >> CODE_BITS) & mask) as u32, (key & mask) as u32);
        let pm = accs[x].pm;
        per[i].push((ci, j as u8, cj, pm));
        if i != j {
            per[j].push((cj, i as u8, ci, pm));
        }
    }
    let mut out = Fx { k, dims: Default::default() };
    for f in 0..NFX {
        let v = &mut per[f];
        v.sort_unstable_by_key(|e| (e.0, e.1, e.2));
        let fd = dict(f);
        let mut i = 0;
        while i < v.len() {
            let a = v[i].0;
            let mut b = Block::default();
            while i < v.len() && v[i].0 == a {
                let (_, j, cj, pm) = v[i];
                if j as usize == f {
                    b.own = pm;
                } else {
                    b.lists[j as usize].push((dict(j as usize)[cj as usize], pm));
                }
                i += 1;
            }
            out.dims[f].push((fd[a as usize], b));
        }
    }
    Some(out)
}

fn put_m(b: &mut Vec<u8>, x: &Metrics) {
    for v in [x.pv, x.ev, x.vis, x.ses, x.bnc, x.dur] {
        enc::put_uvarint(b, v as u64);
    }
}

fn get_m(b: &[u8], p: &mut usize) -> Result<Metrics> {
    let mut v = [0i64; 6];
    for x in v.iter_mut() {
        let y = enc::uvarint(b, p)?;
        if y > 1 << 62 {
            return Err(Error::BadEncoding);
        }
        *x = y as i64;
    }
    Ok(Metrics { pv: v[0], ev: v[1], vis: v[2], ses: v[3], bnc: v[4], dur: v[5] })
}

fn put_pm(b: &mut Vec<u8>, x: &PM) {
    put_m(b, &x.w);
    let z = Metrics::default();
    if x.p[0] == z && x.p[1] == x.w {
        b.push(1);
    } else if x.p[1] == z && x.p[0] == x.w {
        b.push(0);
    } else {
        b.push(2);
        put_m(b, &x.p[0]);
        put_m(b, &x.p[1]);
    }
}

fn get_pm(b: &[u8], p: &mut usize) -> Result<PM> {
    let w = get_m(b, p)?;
    let tag = *b.get(*p).ok_or(Error::BadEncoding)?;
    *p += 1;
    let z = Metrics::default();
    Ok(match tag {
        0 => PM { w, p: [w, z] },
        1 => PM { w, p: [z, w] },
        2 => PM { w, p: [get_m(b, p)?, get_m(b, p)?] },
        _ => return Err(Error::BadEncoding),
    })
}

/// A block's payload; `skip` = F's own index in a precomputed block (no list for F itself).
pub fn encode_block(b: &mut Vec<u8>, skip: Option<usize>, blk: &Block) {
    put_pm(b, &blk.own);
    for (j, l) in blk.lists.iter().enumerate() {
        if Some(j) == skip {
            continue;
        }
        enc::put_uvarint(b, l.len() as u64);
        for (key, pm) in l {
            enc::put_str(b, key);
            put_pm(b, pm);
        }
    }
}

pub fn decode_block<'a>(skip: Option<usize>, b: &'a [u8]) -> Result<Block<'a>> {
    let mut p = 0;
    decode_block_at(skip, b, &mut p)
}

fn decode_block_at<'a>(skip: Option<usize>, b: &'a [u8], at: &mut usize) -> Result<Block<'a>> {
    let mut p = *at;
    let mut blk = Block { own: get_pm(b, &mut p)?, ..Default::default() };
    for (j, l) in blk.lists.iter_mut().enumerate() {
        if Some(j) == skip {
            continue;
        }
        let n = enc::uvarint(b, &mut p)?;
        if n > (b.len() - p) as u64 {
            return Err(Error::BadEncoding);
        }
        l.reserve(n as usize);
        for _ in 0..n {
            let key = enc::str(b, &mut p)?;
            if l.last().is_some_and(|x| x.0 >= key) {
                return Err(Error::BadEncoding);
            }
            l.push((key, get_pm(b, &mut p)?));
        }
    }
    if p != b.len() {
        return Err(Error::BadEncoding);
    }
    Ok(blk)
}

// ---------------------------------------------------------------- filter-set blocks (on demand)
//
// The precomputed blocks above cost more than the raw columns (path x anything has about as many
// pairs as events). What ships instead is the same block computed on demand, for the
// one filter set a view uses: `query::fx_block` scans a day's visitor-disjoint shards where the data
// lives (the site's Durable Object), and the host caches the result per (day segments, filters, k).
// Payload: uvarint 2 | uvarint k | own PM | for every FX dimension: uvarint n, n x (str key, PM).

const SET_VERSION: u64 = 2;

pub fn encode_set_block(blk: &Block, k: u32, codec: u8) -> Vec<u8> {
    let mut raw = Vec::new();
    enc::put_uvarint(&mut raw, SET_VERSION);
    enc::put_uvarint(&mut raw, k as u64);
    encode_block(&mut raw, None, blk);
    let mut out = Vec::new();
    codec::put(&mut out, &raw, codec);
    out
}

/// The block and its split slot from a raw (inflated) payload.
pub fn decode_set_block(raw: &[u8]) -> Result<(Block<'_>, u32)> {
    let mut p = 0;
    if enc::uvarint(raw, &mut p)? != SET_VERSION {
        return Err(Error::BadEncoding);
    }
    let k = enc::uvarint32(raw, &mut p)?;
    if k as usize >= NSLOTS {
        return Err(Error::BadEncoding);
    }
    Ok((decode_block_at(None, raw, &mut p)?, k))
}

/// Stored set blocks of one day over different visitors -> the stored block of them all.
pub fn join_set_blocks(parts: &[Vec<u8>], codec: u8) -> Result<Vec<u8>> {
    let raws: Vec<Cow<[u8]>> = parts.iter().map(|b| codec::get(b)).collect::<Result<_>>()?;
    let (mut sum, mut k) = (Block::default(), None);
    for raw in &raws {
        let (b, bk) = decode_set_block(raw)?;
        if *k.get_or_insert(bk) != bk {
            return Err(Error::BadMessage);
        }
        sum.own += b.own;
        for (l, more) in sum.lists.iter_mut().zip(b.lists) {
            l.extend(more);
        }
    }
    for l in sum.lists.iter_mut() {
        l.sort_unstable_by(|x, y| x.0.cmp(y.0));
        l.dedup_by(|y, x| {
            let same = x.0 == y.0;
            if same {
                x.1 += y.1;
            }
            same
        });
    }
    Ok(encode_set_block(&sum, k.ok_or(Error::BadMessage)?, codec))
}

pub struct Encoded {
    /// FXDIR raw payload
    pub dir: Vec<u8>,
    /// FXDAT raw payload (stored blocks)
    pub dat: Vec<u8>,
}

pub fn encode(fx: &Fx, codec: u8) -> Encoded {
    let mut dir = Vec::new();
    let mut dat = Vec::new();
    enc::put_uvarint(&mut dir, VERSION);
    enc::put_uvarint(&mut dir, fx.k as u64);
    let mut raw = Vec::new();
    for (f, vals) in fx.dims.iter().enumerate() {
        enc::put_uvarint(&mut dir, vals.len() as u64);
        for (v, blk) in vals {
            raw.clear();
            encode_block(&mut raw, Some(f), blk);
            let at = dat.len();
            codec::put(&mut dat, &raw, codec);
            enc::put_str(&mut dir, v);
            enc::put_uvarint(&mut dir, (dat.len() - at) as u64);
        }
    }
    Encoded { dir, dat }
}

/// A decoded FXDIR: per F the values with their stored block's [offset, end) in FXDAT.
pub struct Dir<'a> {
    pub k: u32,
    pub vals: [Vec<(&'a [u8], usize, usize)>; NFX],
}

pub fn decode_dir(b: &[u8], dat_len: usize) -> Result<Dir<'_>> {
    let mut p = 0;
    if enc::uvarint(b, &mut p)? != VERSION {
        return Err(Error::BadEncoding);
    }
    let k = enc::uvarint32(b, &mut p)?;
    if k as usize >= NSLOTS {
        return Err(Error::BadEncoding);
    }
    let mut d = Dir { k, vals: Default::default() };
    let mut at = 0usize;
    for vals in d.vals.iter_mut() {
        let n = enc::uvarint(b, &mut p)?;
        if n > (b.len() - p) as u64 {
            return Err(Error::BadEncoding);
        }
        for _ in 0..n {
            let v = enc::str(b, &mut p)?;
            let len = enc::uvarint(b, &mut p)?;
            if len == 0 || len > (dat_len - at) as u64 || vals.last().is_some_and(|x: &(&[u8], usize, usize)| x.0 >= v) {
                return Err(Error::BadEncoding);
            }
            vals.push((v, at, at + len as usize));
            at += len as usize;
        }
    }
    if p != b.len() || at != dat_len {
        return Err(Error::BadEncoding);
    }
    Ok(d)
}

/// The FX of visitor-disjoint shards of one day (the day rollup): blocks add up per key. None if the
/// shards were split at different slots.
pub fn sum<'a>(dirs: &[Dir<'a>], dats: &[&'a [u8]], arena: &'a mut Vec<Cow<'a, [u8]>>) -> Result<Option<Fx<'a>>> {
    let Some(k) = dirs.first().map(|d| d.k) else { return Err(Error::BadMessage) };
    if dirs.iter().any(|d| d.k != k) {
        return Ok(None);
    }
    // decompress every block once (the arena owns them), then decode and merge per F
    for (d, dat) in dirs.iter().zip(dats) {
        for vals in &d.vals {
            for &(_, o0, o1) in vals {
                arena.push(codec::get(&dat[o0..o1])?);
            }
        }
    }
    let arena: &'a [Cow<'a, [u8]>] = arena;
    let mut out = Fx { k, dims: Default::default() };
    let mut ai = 0;
    let mut per: [Vec<(&'a [u8], usize)>; NFX] = Default::default();
    for d in dirs {
        for (f, vals) in d.vals.iter().enumerate() {
            for &(v, _, _) in vals {
                per[f].push((v, ai));
                ai += 1;
            }
        }
    }
    for f in 0..NFX {
        let v = &mut per[f];
        v.sort_by(|x, y| x.0.cmp(y.0));
        let mut i = 0;
        while i < v.len() {
            let a = v[i].0;
            let mut blk = Block::default();
            let mut lists: [Vec<(&'a [u8], PM)>; NFX] = Default::default();
            while i < v.len() && v[i].0 == a {
                let b = decode_block(Some(f), &arena[v[i].1])?;
                blk.own += b.own;
                for (j, l) in b.lists.into_iter().enumerate() {
                    lists[j].extend(l);
                }
                i += 1;
            }
            for (j, mut l) in lists.into_iter().enumerate() {
                l.sort_by(|x, y| x.0.cmp(y.0));
                let o = &mut blk.lists[j];
                for (key, pm) in l {
                    match o.last_mut() {
                        Some(x) if x.0 == key => x.1 += pm,
                        _ => o.push((key, pm)),
                    }
                }
            }
            out.dims[f].push((a, blk));
        }
    }
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::day;
    use crate::merge::tests::gen;

    #[test]
    fn roundtrip_and_shards_add_up() {
        let evs = gen(7, 3000, 400, 20_000);
        let d = day::build(b"s", 20_000, &evs).unwrap();
        let fx = build(&d, 80).unwrap();
        // own metrics of every value equal the rollup table row
        let ru = crate::rollup::build(&d);
        for (f, &t) in FXT.iter().enumerate() {
            let tb = &ru.tables[t];
            assert_eq!(tb.keys.len(), fx.dims[f].len());
            for ((k, m), (v, b)) in tb.keys.iter().zip(&tb.m).zip(&fx.dims[f]) {
                assert_eq!(k, v);
                assert_eq!(*m, b.own.w);
            }
        }
        let e = encode(&fx, codec::LZ4);
        let dir = decode_dir(&e.dir, e.dat.len()).unwrap();
        for f in 0..NFX {
            for ((v, o0, o1), (v2, blk)) in dir.vals[f].iter().zip(&fx.dims[f]) {
                assert_eq!(v, v2);
                let raw = codec::get(&e.dat[*o0..*o1]).unwrap();
                let b = decode_block(Some(f), &raw).unwrap();
                assert_eq!(b.own, blk.own);
                assert_eq!(b.lists, blk.lists);
            }
        }
        // two visitor shards sum to the whole day's blocks
        let half = |lo: u32, hi: u64| crate::merge::merge(b"s", 20_000, &[&d], lo, hi).unwrap();
        let (a, b) = (half(0, 1 << 31), half(1 << 31, 1 << 32));
        let (ea, eb) = (encode(&build(&a, 80).unwrap(), codec::LZ4), encode(&build(&b, 80).unwrap(), codec::LZ4));
        let dirs = [decode_dir(&ea.dir, ea.dat.len()).unwrap(), decode_dir(&eb.dir, eb.dat.len()).unwrap()];
        let mut arena = Vec::new();
        let s = sum(&dirs, &[&ea.dat, &eb.dat], &mut arena).unwrap().unwrap();
        let es = encode(&s, codec::LZ4);
        assert_eq!(es.dir, e.dir);
        assert_eq!(es.dat, e.dat);
    }
}
