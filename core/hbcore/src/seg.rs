//! HBD2 segments: the stored object format. One immutable object holds a slice of one (site, UTC day):
//! the 47 HBD1 day columns, optionally the 20 HBR2 rollup sections (sealed segments only), and a meta
//! chunk. Every chunk is compressed on its own (codec.rs), so readers fetch any subset with Range
//! requests. Column and section payloads are byte-identical to HBD1/HBR2 after decompression.
//!
//!   "HBD2" | u32 NCH | u32 off[NCH+1] (physical order) | chunks in physical order
//!
//! A chunk of length 0 is absent (unsealed segments have no rollup sections). Physical order puts what
//! the dashboard reads together: meta, the slot section and the ten dashboard tables, then the columns
//! a merge (today) needs, then session columns, then the rest; a reader coalesces neighbours into one
//! Range request.
use crate::codec;
use crate::day::{self, Day, NCOLS};
use crate::enc;
use crate::event::dim;
use crate::rollup::{self, Rollup, NSECS, T_ENTRY, T_EXIT};
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use core::ops::Deref;

pub const MAGIC: &[u8; 4] = b"HBD2";
/// logical chunk ids: 0..NCOLS day columns, NCOLS+s rollup section s, META
pub const NCH: usize = NCOLS + NSECS + 1;
pub const META: usize = NCOLS + NSECS;
pub const DIR_LEN: usize = 8 + 4 * (NCH + 1);

pub const fn sec(s: usize) -> usize {
    NCOLS + s
}

const DASH_DIMS: [usize; 8] = [dim::PATH, dim::REF_HOST, dim::COUNTRY, dim::BROWSER, dim::OS, dim::DEVICE, dim::UTM_SOURCE, dim::EVENT_NAME];

/// PHYS[p] = logical chunk at physical position p.
pub const PHYS: [u8; NCH] = {
    let mut out = [0u8; NCH];
    let mut seen = [false; NCH];
    let mut p = 0;
    macro_rules! push {
        ($x:expr) => {{
            let x: usize = $x;
            if !seen[x] {
                seen[x] = true;
                out[p] = x as u8;
                p += 1;
            }
        }};
    }
    push!(META);
    push!(sec(0));
    push!(sec(1 + dim::PATH));
    push!(sec(1 + T_ENTRY));
    push!(sec(1 + T_EXIT));
    let mut i = 1;
    while i < DASH_DIMS.len() {
        push!(sec(1 + DASH_DIMS[i]));
        i += 1;
    }
    let mut s = 0;
    while s < NSECS {
        push!(sec(s));
        s += 1;
    }
    push!(day::C_HEADER);
    push!(day::C_USER_ROWS);
    push!(day::C_TYP);
    push!(day::C_USER_IDS);
    push!(day::C_TS);
    let mut i = 0;
    while i < DASH_DIMS.len() {
        push!(day::dict_col(DASH_DIMS[i]));
        push!(day::codes_col(DASH_DIMS[i]));
        i += 1;
    }
    push!(day::C_USER_SESS);
    push!(day::C_SESS_ROWS);
    push!(day::C_SESS_PV);
    push!(day::C_SESS_DUR);
    push!(day::C_SESS_ENTRY);
    push!(day::C_SESS_EXIT);
    let mut c = 0;
    while c < NCOLS {
        push!(c);
        c += 1;
    }
    assert!(p == NCH);
    out
};

/// LOGICAL[l] = physical position of logical chunk l.
pub const LOGICAL: [u8; NCH] = {
    let mut out = [0u8; NCH];
    let mut p = 0;
    while p < NCH {
        out[PHYS[p] as usize] = p as u8;
        p += 1;
    }
    out
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Meta {
    pub level: u32,
    /// visitor range [lo, hi) over the first 4 id bytes
    pub lo: u32,
    pub hi: u64,
    pub tmin: i64,
    pub tmax: i64,
    pub n: u32,
    pub nusers: u32,
    pub nsess: u32,
    pub rollup: bool,
}

pub struct Encoded {
    pub obj: Vec<u8>,
    /// physical offsets (NCH+1)
    pub offs: [u32; NCH + 1],
    pub meta: Meta,
}

fn put_meta(b: &mut Vec<u8>, m: &Meta) {
    enc::put_uvarint(b, 2);
    enc::put_uvarint(b, m.level as u64);
    enc::put_uvarint(b, m.rollup as u64);
    enc::put_uvarint(b, m.lo as u64);
    enc::put_uvarint(b, m.hi);
    enc::put_varint(b, m.tmin);
    enc::put_varint(b, m.tmax);
    enc::put_uvarint(b, m.n as u64);
    enc::put_uvarint(b, m.nusers as u64);
    enc::put_uvarint(b, m.nsess as u64);
}

pub fn get_meta(b: &[u8]) -> Result<Meta> {
    let mut p = 0;
    if enc::uvarint(b, &mut p)? != 2 {
        return Err(Error::BadEncoding);
    }
    let level = enc::uvarint32(b, &mut p)?;
    let rollup = match enc::uvarint(b, &mut p)? {
        0 => false,
        1 => true,
        _ => return Err(Error::BadEncoding),
    };
    let lo = enc::uvarint32(b, &mut p)?;
    let hi = enc::uvarint(b, &mut p)?;
    let m = Meta {
        level,
        rollup,
        lo,
        hi,
        tmin: enc::varint(b, &mut p)?,
        tmax: enc::varint(b, &mut p)?,
        n: enc::uvarint32(b, &mut p)?,
        nusers: enc::uvarint32(b, &mut p)?,
        nsess: enc::uvarint32(b, &mut p)?,
    };
    if p != b.len() || hi > crate::merge::FULL_HI || lo as u64 >= hi {
        return Err(Error::BadEncoding);
    }
    Ok(m)
}

/// Encodes a fully built day (and its rollup when sealing) as one segment object.
pub fn encode(d: &Day, r: Option<&Rollup>, level: u32, lo: u32, hi: u64, codec: u8) -> Encoded {
    let de = day::encode(d);
    let re = r.map(rollup::encode);
    let meta = Meta {
        level,
        lo,
        hi,
        tmin: d.ts.iter().copied().min().unwrap_or(0),
        tmax: d.ts.iter().copied().max().unwrap_or(0),
        n: d.n,
        nusers: d.nusers,
        nsess: d.nsess,
        rollup: r.is_some(),
    };
    assemble(Some(&de), re.as_ref(), &meta, codec)
}

/// A rollup-only segment ("day rollup"): the summed rollup of a closed day's visitor shards, no columns.
pub fn encode_rollup_only(r: &Rollup, meta: Meta, codec: u8) -> Encoded {
    let re = rollup::encode(r);
    assemble(None, Some(&re), &Meta { rollup: true, ..meta }, codec)
}

fn assemble(de: Option<&day::Encoded>, re: Option<&rollup::Encoded>, meta: &Meta, codec: u8) -> Encoded {
    let meta = *meta;
    let mut mb = Vec::new();
    put_meta(&mut mb, &meta);
    let mut obj: Vec<u8> = Vec::with_capacity(DIR_LEN + de.map_or(0, |x| x.blob.len()) / 2);
    obj.resize(DIR_LEN, 0);
    let mut offs = [0u32; NCH + 1];
    for (p, &l) in PHYS.iter().enumerate() {
        offs[p] = obj.len() as u32;
        let l = l as usize;
        if l < NCOLS {
            if let Some(de) = de {
                codec::put(&mut obj, &de.blob[de.offs[l] as usize..de.offs[l + 1] as usize], codec);
            }
        } else if l < META {
            if let Some(re) = re {
                let s = l - NCOLS;
                codec::put(&mut obj, &re.blob[re.offs[s] as usize..re.offs[s + 1] as usize], codec);
            }
        } else {
            codec::put(&mut obj, &mb, codec::RAW);
        }
    }
    offs[NCH] = obj.len() as u32;
    obj[0..4].copy_from_slice(MAGIC);
    obj[4..8].copy_from_slice(&(NCH as u32).to_le_bytes());
    for (i, o) in offs.iter().enumerate() {
        obj[8 + 4 * i..12 + 4 * i].copy_from_slice(&o.to_le_bytes());
    }
    Encoded { obj, offs, meta }
}

/// A sealed segment without its visitors' ids. All other chunks stay as they are stored.
pub fn forget(obj: &[u8]) -> Result<Encoded> {
    let stored = split(obj)?;
    let meta = get_meta(&codec::get(stored[META].ok_or(Error::BadEncoding)?)?)?;
    if !meta.rollup || stored[day::C_USER_IDS].is_none() || meta.nusers as u64 > meta.hi - meta.lo as u64 {
        return Err(Error::BadQuery);
    }
    let mut out = Vec::with_capacity(obj.len());
    out.extend_from_slice(&obj[..DIR_LEN]);
    let mut offs = [0u32; NCH + 1];
    for (p, &l) in PHYS.iter().enumerate() {
        offs[p] = out.len() as u32;
        if l as usize == day::C_USER_IDS {
            codec::put(&mut out, &day::forgotten(meta.lo, meta.hi), codec::RAW);
        } else {
            out.extend_from_slice(stored[l as usize].unwrap_or(b""));
        }
    }
    offs[NCH] = out.len() as u32;
    for (i, o) in offs.iter().enumerate() {
        out[8 + 4 * i..12 + 4 * i].copy_from_slice(&o.to_le_bytes());
    }
    Ok(Encoded { obj: out, offs, meta })
}
/// Whether a stored visitor column of this length holds no ids: one id alone takes more.
pub fn is_forgotten(stored_len: u32) -> bool {
    stored_len < 16
}

/// Stored chunks of a whole object, by logical id (None when absent).
pub fn split(obj: &[u8]) -> Result<[Option<&[u8]>; NCH]> {
    let phys = day::split_dir::<NCH>(obj, MAGIC)?;
    let mut out = [None; NCH];
    for (p, c) in phys.iter().enumerate() {
        out[PHYS[p] as usize] = c.filter(|x| !x.is_empty());
    }
    Ok(out)
}

/// Raw (decompressed) chunks by logical id.
pub fn inflate<'a>(stored: &[Option<&'a [u8]>; NCH]) -> Result<Vec<Option<Cow<'a, [u8]>>>> {
    stored.iter().map(|c| c.map(codec::get).transpose()).collect()
}

/// `inflate` for all segments of a piece of work, into one buffer that the next piece uses again. A day has a dozen or
/// more chunks, and a new buffer for each is slow: most allocators ask the system for every large one, and threads queue there.
pub fn inflate_in<'b>(stored: &[[Option<&'b [u8]>; NCH]], buf: &'b mut Vec<u8>) -> Result<Vec<[Option<&'b [u8]>; NCH]>> {
    let mut n = 0;
    for c in stored.iter().flatten().flatten() {
        n += codec::room(c)?;
    }
    if buf.len() < n {
        buf.resize(n, 0);
    }
    let mut free = &mut buf[..];
    let mut out = Vec::with_capacity(stored.len());
    for s in stored {
        let mut raw = [None; NCH];
        for (r, c) in raw.iter_mut().zip(s) {
            *r = c.map(|c| codec::get_in(c, &mut free)).transpose()?;
        }
        out.push(raw);
    }
    Ok(out)
}

pub fn cols_of<'b, B: Deref<Target = [u8]>>(raw: &'b [Option<B>]) -> day::Cols<'b> {
    core::array::from_fn(|c| raw[c].as_deref())
}

pub fn secs_of<'b, B: Deref<Target = [u8]>>(raw: &'b [Option<B>]) -> [Option<&'b [u8]>; NSECS] {
    core::array::from_fn(|s| raw[sec(s)].as_deref())
}

pub fn decode_rollup<'b, B: Deref<Target = [u8]>>(raw: &'b [Option<B>], r: &mut Rollup<'b>) -> Result<()> {
    rollup::decode_into(r, &secs_of(raw))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phys_is_a_permutation() {
        let mut seen = [false; NCH];
        for &p in PHYS.iter() {
            assert!(!seen[p as usize]);
            seen[p as usize] = true;
        }
        for l in 0..NCH {
            assert_eq!(PHYS[LOGICAL[l] as usize] as usize, l);
        }
        assert_eq!(PHYS[0] as usize, META);
    }
}
