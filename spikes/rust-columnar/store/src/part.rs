//! Part files, format v3 (Go: part.go + part3.go). A part is a pure function of one (site, UTC day)'s
//! ordered events. Prefix [magic 8][version u32][header len u32][header crc u32], header with a flat
//! section table, then the sections: dictionaries, stable-id dictionary, edges, rollups, user chunks,
//! then numBlockCols columns per block.

use crate::enc::{self, decode_u32s, decode_u32s_at, decode_u64s, encode_u32s, encode_u64s, max_u32, Codec};
use crate::error::{Error, Result};
use crate::event::*;
use crate::fs::{File, Fs};
use crate::rollup::{build_rollups, NUM_ROLLS};
use crate::varint::{put_str, put_uvarint, put_varint, uvarint, Reader};
use crate::view::*;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;

pub const PART_MAGIC: &[u8; 8] = b"HMBLPART";
pub const PART_VERSION: u32 = 3;
pub const PREFIX_SIZE: usize = 20;
pub const MAX_HEADER: u32 = 16 << 20;
pub const MAX_SECTION_RAW: u64 = 1 << 32;
pub const USER_CHUNK: usize = 4096;

pub const C_TS: usize = 0;
pub const C_TYP: usize = 1;
pub const C_FROWS: usize = 2;
pub const C_FUSER: usize = 3;
pub const C_FFIRST: usize = 4;
pub const C_FDUR: usize = 5;
pub const C_FPV: usize = 6;
pub const C_FENTRY: usize = 7;
pub const C_FEXIT: usize = 8;
pub const C_STABLE: usize = 9;
pub const C_DIM0: usize = 10;

pub const PS_DICT0: usize = 0;
pub const PS_STABLE_DICT: usize = NUM_DIMS;
pub const PS_EDGES: usize = PS_STABLE_DICT + 1;
pub const PS_ROLL0: usize = PS_EDGES + 1;
pub const NUM_PART_SECS: usize = PS_ROLL0 + 2 * NUM_ROLLS;

pub const SEC_ZSTD: u8 = 1;

pub fn crc(b: &[u8]) -> u32 {
    crc32c::crc32c(b)
}

// ---- dictionaries ----

/// A sorted dictionary as one blob plus offsets.
#[derive(Debug, Default)]
pub struct StrDict {
    pub blob: Vec<u8>,
    pub off: Vec<u32>, // n+1
}

impl StrDict {
    #[inline]
    pub fn n(&self) -> usize {
        self.off.len() - 1
    }
    #[inline]
    pub fn get(&self, i: usize) -> &[u8] {
        &self.blob[self.off[i] as usize..self.off[i + 1] as usize]
    }
    pub fn size(&self) -> usize {
        self.blob.len() + 4 * self.off.len() + 64
    }
}

pub fn dict_from_strings(ss: &[Arc<str>]) -> StrDict {
    let n: usize = ss.iter().map(|s| s.len()).sum();
    let mut d = StrDict { blob: Vec::with_capacity(n), off: vec![0; ss.len() + 1] };
    for (i, s) in ss.iter().enumerate() {
        d.blob.extend_from_slice(s.as_bytes());
        d.off[i + 1] = d.blob.len() as u32;
    }
    d
}

pub fn enc_dict3(d: &[Arc<str>]) -> Vec<u8> {
    let n: usize = d.iter().map(|s| s.len() + 2).sum();
    let mut b = Vec::with_capacity(n + 8);
    put_uvarint(&mut b, d.len() as u64);
    for s in d {
        put_uvarint(&mut b, s.len() as u64);
    }
    for s in d {
        b.extend_from_slice(s.as_bytes());
    }
    b
}

pub fn dec_dict3(b: &[u8]) -> std::result::Result<StrDict, &'static str> {
    let (n, k) = uvarint(b);
    if k <= 0 || n == 0 || n > b.len() as u64 {
        return Err("bad dict");
    }
    let mut b = &b[k as usize..];
    let mut off = vec![0u32; n as usize + 1];
    let mut total: u64 = 0;
    for i in 0..n as usize {
        let (l, k) = uvarint(b);
        if k <= 0 || l > b.len() as u64 {
            return Err("bad dict");
        }
        b = &b[k as usize..];
        total += l;
        if total > b.len() as u64 + (1u64 << 32) {
            return Err("bad dict");
        }
        off[i + 1] = total as u32;
    }
    if total != b.len() as u64 {
        return Err("bad dict");
    }
    let d = StrDict { blob: b.to_vec(), off };
    if d.off[1] != 0 {
        return Err("bad dict: must start with the empty string");
    }
    for i in 1..n as usize {
        if d.get(i - 1) >= d.get(i) {
            return Err("dict not sorted");
        }
    }
    Ok(d)
}

pub fn enc_uuids(d: &[Uuid]) -> Vec<u8> {
    let mut b = Vec::with_capacity(16 * d.len());
    for u in d {
        b.extend_from_slice(u);
    }
    b
}

pub fn dec_uuids(b: &[u8]) -> std::result::Result<Vec<Uuid>, &'static str> {
    if b.len() % 16 != 0 {
        return Err("bad uuid list");
    }
    let mut out: Vec<Uuid> = Vec::with_capacity(b.len() / 16);
    for c in b.chunks_exact(16) {
        let u: Uuid = c.try_into().unwrap();
        if let Some(p) = out.last() {
            if *p >= u {
                return Err("uuid list not sorted");
            }
        }
        out.push(u);
    }
    Ok(out)
}

// ---- edge fragments ----

pub const EDGE_FIRST: u8 = 1;
pub const EDGE_LAST: u8 = 2;

#[derive(Clone, Debug, Default)]
pub struct EdgeTable {
    pub frag: Vec<i32>,
    pub flags: Vec<u8>,
    pub user: Vec<Uuid>,
    pub ucode: Vec<u32>,
    pub first: Vec<i64>,
    pub last: Vec<i64>,
    pub pv: Vec<u32>,
    pub rows: Vec<u32>,
    pub entry: Vec<u32>,
    pub exit: Vec<u32>,
}

impl EdgeTable {
    pub fn n(&self) -> usize {
        self.frag.len()
    }
}

pub fn compute_edges(t: &FragTable, day: i64) -> EdgeTable {
    let mut e = EdgeTable::default();
    let (start, end) = (day * DAY_US, (day + 1) * DAY_US);
    let nf = t.n();
    for f in 0..nf {
        let mut fl = 0u8;
        if (f == 0 || t.user[f - 1] != t.user[f]) && t.first[f] < start + GAP_US {
            fl |= EDGE_FIRST;
        }
        if (f == nf - 1 || t.user[f + 1] != t.user[f]) && t.last[f] >= end - GAP_US {
            fl |= EDGE_LAST;
        }
        if fl != 0 {
            e.frag.push(f as i32);
            e.flags.push(fl);
            e.user.push(t.users[t.user[f] as usize]);
            e.ucode.push(t.user[f]);
            e.rows.push(t.rows[f + 1] - t.rows[f]);
            e.first.push(t.first[f]);
            e.last.push(t.last[f]);
            e.pv.push(t.pv[f]);
            e.entry.push(t.entry[f]);
            e.exit.push(t.exit[f]);
        }
    }
    e
}

pub fn enc_edges(e: &EdgeTable, day: i64) -> Vec<u8> {
    let mut b = Vec::new();
    put_uvarint(&mut b, e.n() as u64);
    let mut pf = 0i32;
    for i in 0..e.n() {
        put_uvarint(&mut b, (e.frag[i] - pf) as u64);
        pf = e.frag[i];
        b.push(e.flags[i]);
        b.extend_from_slice(&e.user[i]);
        put_uvarint(&mut b, e.ucode[i] as u64);
        put_uvarint(&mut b, e.rows[i] as u64);
        put_varint(&mut b, e.first[i] - day * DAY_US);
        put_varint(&mut b, e.last[i] - e.first[i]);
        put_uvarint(&mut b, e.pv[i] as u64);
        put_uvarint(&mut b, e.entry[i] as u64);
        put_uvarint(&mut b, e.exit[i] as u64);
    }
    b
}

pub fn dec_edges(b: &[u8], day: i64, nf: usize, n_paths: usize) -> std::result::Result<EdgeTable, &'static str> {
    let bad = "bad edge table";
    let (n, k) = uvarint(b);
    if k <= 0 || n > b.len() as u64 {
        return Err(bad);
    }
    let n = n as usize;
    let mut r = Reader::new(&b[k as usize..]);
    let mut e = EdgeTable {
        frag: vec![0; n],
        flags: vec![0; n],
        user: vec![[0; 16]; n],
        ucode: vec![0; n],
        rows: vec![0; n],
        first: vec![0; n],
        last: vec![0; n],
        pv: vec![0; n],
        entry: vec![0; n],
        exit: vec![0; n],
    };
    let mut pf: u64 = 0;
    for i in 0..n {
        let d = r.uv().ok_or(bad)?;
        if (i > 0 && d == 0) || d > nf as u64 {
            return Err(bad);
        }
        pf += d;
        if pf >= nf as u64 || r.b.len() < 17 {
            return Err(bad);
        }
        e.frag[i] = pf as i32;
        e.flags[i] = r.b[0];
        if r.b[0] == 0 || r.b[0] > EDGE_FIRST | EDGE_LAST {
            return Err(bad);
        }
        e.user[i].copy_from_slice(&r.b[1..17]);
        r.b = &r.b[17..];
        if i > 0 && e.user[i - 1] > e.user[i] {
            return Err(bad);
        }
        let uc = r.uv();
        let rw = r.uv();
        let (Some(uc), Some(rw)) = (uc, rw) else { return Err(bad) };
        if uc >= nf as u64 || rw == 0 || rw > 1 << 31 {
            return Err(bad);
        }
        e.ucode[i] = uc as u32;
        e.rows[i] = rw as u32;
        let f = r.sv();
        let l = r.sv();
        let (Some(f), Some(l)) = (f, l) else { return Err(bad) };
        if f < 0 || f >= DAY_US || l < 0 || f + l >= DAY_US {
            return Err(bad);
        }
        e.first[i] = f + day * DAY_US;
        e.last[i] = e.first[i] + l;
        let pv = r.uv();
        let en = r.uv();
        let ex = r.uv();
        let (Some(pv), Some(en), Some(ex)) = (pv, en, ex) else { return Err(bad) };
        if pv > 1 << 31 || en >= n_paths as u64 || ex >= n_paths as u64 {
            return Err(bad);
        }
        e.pv[i] = pv as u32;
        e.entry[i] = en as u32;
        e.exit[i] = ex as u32;
    }
    if !r.b.is_empty() {
        return Err(bad);
    }
    Ok(e)
}

// ---- writer ----

/// Cuts the fragments into blocks: fragment index boundaries.
pub fn block_ranges(t: &FragTable, target: usize) -> Vec<usize> {
    let mut cuts = vec![0];
    let nf = t.n();
    let mut start = 0u32;
    for f in 0..nf {
        if (t.rows[f + 1] - start) as usize >= target && f + 1 < nf {
            cuts.push(f + 1);
            start = t.rows[f + 1];
        }
    }
    cuts.push(nf);
    cuts
}

pub fn zstd_compress(raw: &[u8]) -> Vec<u8> {
    zstd::bulk::compress(raw, 3).expect("zstd compress")
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Sec3 {
    pub off: u64,
    pub clen: u32,
    pub raw_len: u32,
    pub crc: u32,
    pub flags: u8,
}

struct Writer {
    out: Vec<u8>,
    table: Vec<Sec3>,
}

impl Writer {
    fn add(&mut self, raw: &[u8], want_zstd: bool, try_zstd: bool) {
        let mut s = Sec3 { raw_len: raw.len() as u32, off: self.out.len() as u64, ..Default::default() };
        let comp;
        let mut stored = raw;
        if !raw.is_empty() && (want_zstd || try_zstd) {
            comp = zstd_compress(raw);
            if want_zstd || comp.len() < raw.len() - raw.len() / 8 {
                stored = &comp;
                s.flags |= SEC_ZSTD;
            }
        }
        s.clen = stored.len() as u32;
        s.crc = crc(stored);
        self.out.extend_from_slice(stored);
        self.table.push(s);
    }
}

/// Turns a view into the bytes of a v3 part file. Deterministic.
pub fn encode_part(site: &str, v: &View) -> Result<Vec<u8>> {
    let ts = v.ts()?;
    let typ = v.typ()?;
    let ft = v.frags()?;
    let (sc, sd) = v.stable()?;
    let codec = crate::config::default_codec();
    let (mut min_t, mut max_t) = (0i64, 0i64);
    for (i, &t) in ts.iter().enumerate() {
        if i == 0 || t < min_t {
            min_t = t;
        }
        if i == 0 || t > max_t {
            max_t = t;
        }
    }
    let day = v.day();
    let cuts = block_ranges(&ft, crate::config::block_rows());
    let mut dim_c: Vec<Arc<Vec<u32>>> = Vec::with_capacity(NUM_DIMS);
    let mut dim_d: Vec<Strs> = Vec::with_capacity(NUM_DIMS);
    for i in 0..NUM_DIMS {
        let (c, d) = v.dim(i)?;
        dim_c.push(c);
        dim_d.push(d);
    }
    let mut w = Writer { out: Vec::new(), table: Vec::new() };
    let fixed = codec == Codec::FixedZstd;
    let tryz = codec == Codec::PackedZstd;
    for d in &dim_d {
        w.add(&enc_dict3(d), true, false);
    }
    w.add(&enc_uuids(&sd), fixed, tryz);
    let edges = compute_edges(&ft, day);
    w.add(&enc_edges(&edges, day), true, false);
    let rolls = build_rollups(&ft, &typ, &edges, &dim_c, &dim_d);
    for rb in rolls.iter() {
        let (counters, lists) = rb.encode();
        w.add(&counters, false, tryz || fixed);
        w.add(&lists, false, tryz || fixed);
    }
    let n_chunks = ft.users.len().div_ceil(USER_CHUNK);
    for c in 0..n_chunks {
        w.add(&enc_uuids(&ft.users[c * USER_CHUNK..((c + 1) * USER_CHUNK).min(ft.users.len())]), fixed, tryz);
    }
    let mut head = Vec::new();
    put_str(&mut head, site.as_bytes());
    put_varint(&mut head, day);
    put_uvarint(&mut head, ts.len() as u64);
    put_varint(&mut head, min_t);
    put_varint(&mut head, max_t);
    put_uvarint(&mut head, ft.users.len() as u64);
    put_uvarint(&mut head, sd.len() as u64);
    put_uvarint(&mut head, (cuts.len() - 1) as u64);
    let mut u32a: Vec<u32> = Vec::new();
    let mut u64a: Vec<u64> = Vec::new();
    let mut col: Vec<u8> = Vec::new();
    for b in 0..cuts.len() - 1 {
        let (f0, f1) = (cuts[b], cuts[b + 1]);
        let (r0, r1) = (ft.rows[f0] as usize, ft.rows[f1] as usize);
        put_uvarint(&mut head, (r1 - r0) as u64);
        put_uvarint(&mut head, (f1 - f0) as u64);
        let (nr, nf) = (r1 - r0, f1 - f0);
        grow(&mut u64a, nr);
        for f in f0..f1 {
            let (a, z) = (ft.rows[f] as usize, ft.rows[f + 1] as usize);
            u64a[a - r0] = 0;
            for r in a + 1..z {
                u64a[r - r0] = (ts[r] - ts[r - 1]) as u64;
            }
        }
        col.clear();
        encode_u64s(&mut col, &u64a);
        w.add(&col, fixed, tryz);
        grow(&mut u32a, nr);
        for r in r0..r1 {
            u32a[r - r0] = typ[r] as u32;
        }
        col.clear();
        encode_u32s(&mut col, &u32a, codec);
        w.add(&col, fixed, tryz);
        grow(&mut u32a, nf);
        for f in f0..f1 {
            u32a[f - f0] = ft.rows[f + 1] - ft.rows[f];
        }
        col.clear();
        encode_u32s(&mut col, &u32a, codec);
        w.add(&col, fixed, tryz);
        let mut prev = 0u32;
        for f in f0..f1 {
            u32a[f - f0] = ft.user[f].wrapping_sub(prev);
            prev = ft.user[f];
        }
        col.clear();
        encode_u32s(&mut col, &u32a, codec);
        w.add(&col, fixed, tryz);
        grow(&mut u64a, nf);
        for f in f0..f1 {
            u64a[f - f0] = (ft.first[f] - day * DAY_US) as u64;
        }
        col.clear();
        encode_u64s(&mut col, &u64a);
        w.add(&col, fixed, tryz);
        for f in f0..f1 {
            u64a[f - f0] = (ft.last[f] - ft.first[f]) as u64;
        }
        col.clear();
        encode_u64s(&mut col, &u64a);
        w.add(&col, fixed, tryz);
        for src in [&ft.pv[f0..f1], &ft.entry[f0..f1], &ft.exit[f0..f1], &sc[r0..r1]] {
            col.clear();
            encode_u32s(&mut col, src, codec);
            w.add(&col, fixed, tryz);
        }
        for c in &dim_c {
            col.clear();
            encode_u32s(&mut col, &c[r0..r1], codec);
            w.add(&col, fixed, tryz);
        }
    }
    put_uvarint(&mut head, w.table.len() as u64);
    for s in &w.table {
        put_uvarint(&mut head, s.off);
        put_uvarint(&mut head, s.clen as u64);
        put_uvarint(&mut head, s.raw_len as u64);
        head.extend_from_slice(&s.crc.to_le_bytes());
        head.push(s.flags);
    }
    let mut res = Vec::with_capacity(PREFIX_SIZE + head.len() + w.out.len());
    res.extend_from_slice(PART_MAGIC);
    res.extend_from_slice(&PART_VERSION.to_le_bytes());
    res.extend_from_slice(&(head.len() as u32).to_le_bytes());
    res.extend_from_slice(&crc(&head).to_le_bytes());
    res.extend_from_slice(&head);
    res.extend_from_slice(&w.out);
    Ok(res)
}

// ---- dictionary cache ----

/// A byte-bounded LRU of decoded dictionaries, shared by the parts of a store (Go: colCache).
pub struct DictCache {
    inner: Mutex<CacheInner>,
}

struct CacheInner {
    budget: usize,
    used: usize,
    tick: u64,
    m: HashMap<(u64, u8), (Arc<StrDict>, usize, u64)>,
}

impl DictCache {
    pub fn new(budget: usize) -> Arc<DictCache> {
        Arc::new(DictCache { inner: Mutex::new(CacheInner { budget, used: 0, tick: 0, m: HashMap::new() }) })
    }
    fn get(&self, k: (u64, u8)) -> Option<Arc<StrDict>> {
        let mut c = self.inner.lock();
        c.tick += 1;
        let t = c.tick;
        c.m.get_mut(&k).map(|e| {
            e.2 = t;
            e.0.clone()
        })
    }
    fn put(&self, k: (u64, u8), v: Arc<StrDict>, size: usize) {
        let mut c = self.inner.lock();
        if c.m.contains_key(&k) {
            return;
        }
        c.tick += 1;
        let t = c.tick;
        c.m.insert(k, (v, size, t));
        c.used += size;
        while c.used > c.budget && c.m.len() > 1 {
            let (&old, _) = c.m.iter().min_by_key(|(_, e)| e.2).unwrap();
            let e = c.m.remove(&old).unwrap();
            c.used -= e.1;
        }
    }
    fn purge(&self, part: u64) {
        let mut c = self.inner.lock();
        let keys: Vec<_> = c.m.keys().filter(|k| k.0 == part).copied().collect();
        for k in keys {
            let e = c.m.remove(&k).unwrap();
            c.used -= e.1;
        }
    }
}

// ---- reading ----

#[derive(Clone, Copy, Debug, Default)]
pub struct BlockInfo {
    pub rows: usize,
    pub frags: usize,
    pub first_frag: usize,
    pub first_row: usize,
}

#[derive(Debug, Default)]
pub struct PartV3 {
    pub n_users: usize,
    pub n_stable: usize,
    pub n_chunks: usize,
    pub blocks: Vec<BlockInfo>,
    pub secs: Vec<Sec3>,
}

impl PartV3 {
    pub fn user_sec(&self, i: usize) -> usize {
        NUM_PART_SECS + i
    }
    pub fn block_sec(&self, b: usize, c: usize) -> usize {
        NUM_PART_SECS + self.n_chunks + b * NUM_BLOCK_COLS + c
    }
}

/// An open immutable part file.
pub struct Part {
    pub id: u64,
    pub site: String,
    pub day: i64,
    pub rows: usize,
    pub min_ts: i64,
    pub max_ts: i64,
    pub version: u32,
    pub path: String,
    pub data_off: u64,
    pub size: u64,
    pub v3: PartV3,
    f: Box<dyn File>,
    cache: Arc<DictCache>,
    mu: Mutex<()>,
    #[cfg(feature = "mmap")]
    map: Option<memmap2::Mmap>,
}

impl Drop for Part {
    fn drop(&mut self) {
        self.cache.purge(self.id);
    }
}

/// Validates the prefix and header of a part file image (prefix + header bytes).
pub fn parse_part_header(b: &[u8], file_size: u64) -> Result<(String, i64, usize, i64, i64, u32, PartV3, u64)> {
    if b.len() < PREFIX_SIZE || &b[..8] != PART_MAGIC {
        return Err(Error::part("bad magic"));
    }
    let version = u32::from_le_bytes(b[8..12].try_into().unwrap());
    let hl = u32::from_le_bytes(b[12..16].try_into().unwrap());
    if hl > MAX_HEADER || hl as usize > b.len() - PREFIX_SIZE {
        return Err(Error::part("bad header length"));
    }
    let h = &b[PREFIX_SIZE..PREFIX_SIZE + hl as usize];
    if crc(h) != u32::from_le_bytes(b[16..20].try_into().unwrap()) {
        return Err(Error::part("bad header crc"));
    }
    if version == 0 || version > PART_VERSION {
        return Err(Error::part(format!("unknown part version {version}")));
    }
    if version < 3 {
        // The Go store still reads v1/v2 parts to upgrade them; this port does not (see README).
        return Err(Error::part(format!("part version {version} is not supported by the Rust port")));
    }
    let bad = || Error::part("bad header");
    let data_off = (PREFIX_SIZE + hl as usize) as u64;
    let mut r = Reader::new(h);
    let site = r.str().ok_or_else(bad)?;
    let site = std::str::from_utf8(site).map_err(|_| bad())?.to_string();
    let day = r.sv().ok_or_else(bad)?;
    let rows = r.uv().ok_or_else(bad)?;
    if rows > 1 << 31 {
        return Err(bad());
    }
    let min_ts = r.sv().ok_or_else(bad)?;
    let max_ts = r.sv().ok_or_else(bad)?;
    let (nu, ns, nb) = (r.uv(), r.uv(), r.uv());
    let (Some(nu), Some(ns), Some(nb)) = (nu, ns, nb) else { return Err(bad()) };
    if nu > 1 << 31 || ns > 1 << 31 || nb > r.b.len() as u64 {
        return Err(bad());
    }
    let mut t = PartV3 { n_users: nu as usize, n_stable: ns as usize, n_chunks: (nu as usize).div_ceil(USER_CHUNK), ..Default::default() };
    t.blocks = Vec::with_capacity(nb as usize);
    let (mut rsum, mut fsum) = (0usize, 0usize);
    for _ in 0..nb {
        let rr = r.uv();
        let ff = r.uv();
        let (Some(rr), Some(ff)) = (rr, ff) else { return Err(bad()) };
        if rr == 0 || ff == 0 || ff > rr || rr > rows {
            return Err(bad());
        }
        t.blocks.push(BlockInfo { rows: rr as usize, frags: ff as usize, first_row: rsum, first_frag: fsum });
        rsum += rr as usize;
        fsum += ff as usize;
    }
    if rsum != rows as usize {
        return Err(bad());
    }
    let nsec = r.uv().ok_or_else(bad)?;
    if nsec != (NUM_PART_SECS + t.n_chunks + nb as usize * NUM_BLOCK_COLS) as u64 {
        return Err(bad());
    }
    t.secs = Vec::with_capacity(nsec as usize);
    for i in 0..nsec as usize {
        let off = r.uv();
        let cl = r.uv();
        let rl = r.uv();
        let (Some(off), Some(cl), Some(rl)) = (off, cl, rl) else { return Err(bad()) };
        if r.b.len() < 5 || cl > u32::MAX as u64 || rl > u32::MAX as u64 {
            return Err(bad());
        }
        let s = Sec3 {
            off,
            clen: cl as u32,
            raw_len: rl as u32,
            crc: u32::from_le_bytes(r.b[..4].try_into().unwrap()),
            flags: r.b[4],
        };
        r.b = &r.b[5..];
        if s.flags > SEC_ZSTD || (s.flags == 0 && cl != rl) {
            return Err(bad());
        }
        if off > file_size || data_off.saturating_add(off).saturating_add(cl) > file_size {
            return Err(Error::part(format!("section {i} outside file")));
        }
        t.secs.push(s);
    }
    if !r.b.is_empty() {
        return Err(bad());
    }
    Ok((site, day, rows as usize, min_ts, max_ts, version, t, data_off))
}

pub fn open_part(fs: &dyn Fs, path: &str, id: u64, cache: Arc<DictCache>) -> Result<Part> {
    let f = fs.open(path)?;
    let size = f.size()?;
    if size < PREFIX_SIZE as u64 {
        return Err(Error::part(format!("{path}: truncated")));
    }
    let mut pre = [0u8; PREFIX_SIZE];
    f.read_at(&mut pre, 0)?;
    let hl = u32::from_le_bytes(pre[12..16].try_into().unwrap());
    if hl > MAX_HEADER || hl as u64 + PREFIX_SIZE as u64 > size {
        return Err(Error::part(format!("{path}: bad header length")));
    }
    let mut buf = vec![0u8; PREFIX_SIZE + hl as usize];
    f.read_at(&mut buf, 0)?;
    let (site, day, rows, min_ts, max_ts, version, v3, data_off) = parse_part_header(&buf, size).map_err(|e| e.ctx(path))?;
    Ok(Part { id, site, day, rows, min_ts, max_ts, version, path: path.to_string(), data_off, size, v3,
        #[cfg(feature = "mmap")]
        map: if size > 0 { f.map() } else { None },
        f, cache, mu: Mutex::new(()) })
}

thread_local! {
    #[cfg(not(feature = "ruzstd"))]
    static ZDEC: std::cell::RefCell<Option<zstd::bulk::Decompressor<'static>>> = const { std::cell::RefCell::new(None) };
}

/// Decompresses into dst, which must end up exactly cap bytes long (the caller checks).
#[cfg(feature = "ruzstd")]
pub fn zstd_decompress_into(raw: &[u8], dst: &mut Vec<u8>, cap: usize) -> std::result::Result<(), String> {
    // Pure-Rust decoder (ruzstd). Reads at most cap+1 bytes, so an oversized frame shows up as a
    // length mismatch, as with the C decoder's bounded buffer.
    use std::io::Read;
    dst.clear();
    if dst.capacity() < cap {
        dst.reserve(cap + cap / 4);
    }
    let d = ruzstd::decoding::StreamingDecoder::new(raw).map_err(|e| e.to_string())?;
    d.take(cap as u64 + 1).read_to_end(dst).map_err(|e| e.to_string())?;
    if dst.len() > cap {
        return Err("frame larger than its section".into());
    }
    Ok(())
}

#[cfg(not(feature = "ruzstd"))]
pub fn zstd_decompress_into(raw: &[u8], dst: &mut Vec<u8>, cap: usize) -> std::result::Result<(), String> {
    dst.clear();
    if dst.capacity() < cap {
        dst.reserve(cap + cap / 4);
    }
    ZDEC.with(|z| {
        let mut z = z.borrow_mut();
        if z.is_none() {
            *z = Some(zstd::bulk::Decompressor::new().map_err(|e| e.to_string())?);
        }
        z.as_mut().unwrap().decompress_to_buffer(raw, dst).map(|_| ()).map_err(|e| e.to_string())
    })
}

impl Part {
    pub fn corrupt(&self, what: &str, err: impl std::fmt::Display) -> Error {
        Error::part(format!("{}: {}: {}", self.path, what, err))
    }

    /// Reads, checks and decompresses section i into raw/dec; the result aliases one of them.
    pub fn read_sec<'b>(&'b self, i: usize, raw: &'b mut Vec<u8>, dec: &'b mut Vec<u8>) -> Result<&'b [u8]> {
        let s = self.v3.secs[i];
        let n = s.clen as usize;
        #[cfg(feature = "mmap")]
        if let Some(m) = &self.map {
            // Stage B: zero-copy. The section is checked in place and, when stored raw, returned
            // as a slice of the mapping.
            let a = self.data_off as usize + s.off as usize;
            let rb = m.get(a..a + n).ok_or_else(|| Error::part(format!("{}: section {i}: out of bounds", self.path)))?;
            if crc(rb) != s.crc {
                return Err(Error::part(format!("{}: section {i}: crc mismatch", self.path)));
            }
            if s.flags & SEC_ZSTD == 0 {
                return Ok(rb);
            }
            if s.raw_len as u64 > MAX_SECTION_RAW {
                return Err(Error::part(format!("{}: section {i} too large", self.path)));
            }
            zstd_decompress_into(rb, dec, s.raw_len as usize).map_err(|e| Error::part(format!("{}: section {i}: {e}", self.path)))?;
            if dec.len() != s.raw_len as usize {
                return Err(Error::part(format!("{}: section {i}: raw length mismatch", self.path)));
            }
            let _ = raw;
            return Ok(&dec[..]);
        }
        if raw.len() < n {
            if raw.capacity() < n {
                *raw = Vec::with_capacity(n + n / 4);
            }
            raw.resize(n, 0);
        }
        let rb = &mut raw[..n];
        if n > 0 {
            self.f.read_at(rb, self.data_off + s.off).map_err(|e| e.ctx(format!("{}: section {i}", self.path)))?;
        }
        if crc(rb) != s.crc {
            return Err(Error::part(format!("{}: section {i}: crc mismatch", self.path)));
        }
        if s.flags & SEC_ZSTD == 0 {
            return Ok(&raw[..n]);
        }
        if s.raw_len as u64 > MAX_SECTION_RAW {
            return Err(Error::part(format!("{}: section {i} too large", self.path)));
        }
        zstd_decompress_into(&raw[..n], dec, s.raw_len as usize)
            .map_err(|e| Error::part(format!("{}: section {i}: {e}", self.path)))?;
        if dec.len() != s.raw_len as usize {
            return Err(Error::part(format!("{}: section {i}: raw length mismatch", self.path)));
        }
        Ok(&dec[..])
    }

    fn read_sec_owned(&self, i: usize) -> Result<Vec<u8>> {
        let mut buf = PooledBuf::get();
        let BlockBuf { raw, dec, .. } = &mut *buf;
        Ok(self.read_sec(i, raw, dec)?.to_vec())
    }

    /// Dictionary i, through the store's dictionary cache.
    pub fn dict(&self, i: usize) -> Result<Arc<StrDict>> {
        let k = (self.id, i as u8);
        if let Some(d) = self.cache.get(k) {
            return Ok(d);
        }
        let _g = self.mu.lock();
        if let Some(d) = self.cache.get(k) {
            return Ok(d);
        }
        let mut buf = PooledBuf::get();
        let BlockBuf { raw, dec, .. } = &mut *buf;
        let b = self.read_sec(PS_DICT0 + i, raw, dec).map_err(|e| e.ctx(format!("column d3.{}", DIM_NAMES[i])))?;
        let d = dec_dict3(b).map_err(|e| Error::part(format!("{}: column d3.{}: {e}", self.path, DIM_NAMES[i])))?;
        let size = d.size();
        let d = Arc::new(d);
        self.cache.put(k, d.clone(), size);
        Ok(d)
    }

    /// Chunk i of the sorted user list, validated.
    pub fn user_chunk(&self, i: usize) -> Result<Vec<Uuid>> {
        if i >= self.v3.n_chunks {
            return Ok(vec![]);
        }
        let b = self.read_sec_owned(self.v3.user_sec(i))?;
        let want = (self.v3.n_users - i * USER_CHUNK).min(USER_CHUNK);
        if b.len() != 16 * want {
            return Err(self.corrupt("user chunk", "bad length"));
        }
        dec_uuids(&b).map_err(|e| self.corrupt("user chunk", e))
    }

    pub fn stable_dict(&self) -> Result<Vec<Uuid>> {
        let b = self.read_sec_owned(PS_STABLE_DICT)?;
        if b.len() != 16 * self.v3.n_stable {
            return Err(self.corrupt("stable dictionary", "bad length"));
        }
        let d = dec_uuids(&b).map_err(|e| self.corrupt("stable dictionary", e))?;
        if d.is_empty() || d[0] != ZERO_UUID {
            return Err(self.corrupt("stable dictionary", "must start with the zero id"));
        }
        Ok(d)
    }

    pub fn n_frags(&self) -> usize {
        self.v3.blocks.last().map(|b| b.first_frag + b.frags).unwrap_or(0)
    }

    pub fn edges(&self) -> Result<Arc<EdgeTable>> {
        let pd = self.dict(DIM_PATH)?;
        let b = self.read_sec_owned(PS_EDGES)?;
        let e = dec_edges(&b, self.day, self.n_frags(), pd.n()).map_err(|e| self.corrupt("edges", e))?;
        Ok(Arc::new(e))
    }

    /// Streams the part one block at a time from a pooled buffer.
    pub fn blocks(&self, need: &NeedSet, f: &mut dyn FnMut(&Block) -> Result<()>) -> Result<()> {
        let mut buf = PooledBuf::get();
        for bi in 0..self.v3.blocks.len() {
            if let Some(b) = self.read_block(bi, need, &mut buf)? {
                f(&b)?;
            }
        }
        Ok(())
    }

    /// Decodes the wanted columns of block bi into buf and validates what the query loops rely on.
    pub fn read_block<'b>(&self, bi: usize, need: &NeedSet, buf: &'b mut BlockBuf) -> Result<Option<Block<'b>>> {
        let t = &self.v3;
        let info = t.blocks[bi];
        let BlockBuf { raw, dec, u32: cols, frows, tmp: _, u64a, u64b, first, last, ts, sel } = buf;
        let rows = info.rows;
        let nfr = info.frags;
        macro_rules! u32col {
            ($c:expr, $n:expr) => {{
                let c = $c;
                let src = self.read_sec(t.block_sec(bi, c), raw, dec)?;
                grow(&mut cols[c], $n);
                decode_u32s(src, &mut cols[c]).map_err(|_| self.corrupt(&format!("block {bi} column {c}"), "bad column encoding"))?;
            }};
        }
        u32col!(C_FROWS, nfr);
        grow(frows, nfr + 1);
        let mut sum = 0u64;
        frows[0] = 0;
        let mut zero = false;
        for (f, &c) in cols[C_FROWS].iter().enumerate() {
            sum += c as u64;
            frows[f + 1] = sum as u32;
            zero |= c == 0;
        }
        if sum != rows as u64 || zero {
            return Err(self.corrupt("fragments", "rows do not cover the block"));
        }
        let mut have = [false; NUM_BLOCK_COLS];
        have[C_FROWS] = true;
        let mut dicts: [Option<Arc<StrDict>>; NUM_DIMS] = Default::default();
        let mut has_sel = false;
        let mut sparse = false;
        if let Some(pre) = need.pre {
            for i in 0..NUM_DIMS {
                if need.pre_dims & (1 << i) != 0 {
                    let d = self.dict(i)?;
                    u32col!(C_DIM0 + i, rows);
                    if max_u32(&cols[C_DIM0 + i]) as usize >= d.n() {
                        return Err(self.corrupt("codes", "out of range"));
                    }
                    have[C_DIM0 + i] = true;
                    dicts[i] = Some(d);
                }
            }
            let mut dims: [&[u32]; NUM_DIMS] = [&[]; NUM_DIMS];
            for i in 0..NUM_DIMS {
                if have[C_DIM0 + i] {
                    dims[i] = &cols[C_DIM0 + i];
                }
            }
            if !pre(&dims, rows, sel) {
                return Ok(None);
            }
            has_sel = true;
            sparse = sel.len() < rows / 8;
        }
        // A row column and its largest value; only the selected rows when few match.
        macro_rules! row_col {
            ($c:expr) => {{
                let c = $c;
                if !sparse {
                    u32col!(c, rows);
                    max_u32(&cols[c])
                } else {
                    let src = self.read_sec(t.block_sec(bi, c), raw, dec)?;
                    grow(&mut cols[c], rows);
                    decode_u32s_at(src, &mut cols[c], &sel[..]).map_err(|_| self.corrupt(&format!("block {bi} column {c}"), "bad column encoding"))?
                }
            }};
        }
        if need.user {
            u32col!(C_FUSER, nfr);
            let mut u = 0u64;
            for x in cols[C_FUSER].iter_mut() {
                u += *x as u64;
                if u >= t.n_users as u64 {
                    return Err(self.corrupt("fragments", "user out of range"));
                }
                *x = u as u32;
            }
            have[C_FUSER] = true;
        }
        let start = self.day * DAY_US;
        let fl = need.first_last || need.ts;
        if fl {
            {
                let src = self.read_sec(t.block_sec(bi, C_FFIRST), raw, dec)?;
                grow(u64a, nfr);
                decode_u64s(src, u64a).map_err(|_| self.corrupt("fragment times", "bad column encoding"))?;
            }
            {
                let src = self.read_sec(t.block_sec(bi, C_FDUR), raw, dec)?;
                grow(u64b, nfr);
                decode_u64s(src, u64b).map_err(|_| self.corrupt("fragment times", "bad column encoding"))?;
            }
            grow(first, nfr);
            grow(last, nfr);
            let mut over = 0u64;
            for f in 0..nfr {
                let (a, d) = (u64a[f], u64b[f]);
                let s = a.wrapping_add(d);
                over |= a | d | s;
                first[f] = start.wrapping_add(a as i64);
                last[f] = start.wrapping_add(s as i64);
                if s >= DAY_US as u64 {
                    over = 1 << 63;
                }
            }
            if over >> 62 != 0 {
                return Err(self.corrupt("fragment times", "outside the day"));
            }
        }
        if need.ts {
            let src = self.read_sec(t.block_sec(bi, C_TS), raw, dec)?;
            grow(u64a, rows);
            decode_u64s(src, u64a).map_err(|_| self.corrupt("timestamps", "bad column encoding"))?;
            grow(ts, rows);
            for f in 0..nfr {
                let (a, z) = (frows[f] as usize, frows[f + 1] as usize);
                let mut cur = first[f];
                for r in a..z {
                    let d = u64a[r];
                    if d >= DAY_US as u64 {
                        return Err(self.corrupt("timestamps", "outside the day"));
                    }
                    cur += d as i64;
                    ts[r] = cur;
                }
                if cur >= start + DAY_US {
                    return Err(self.corrupt("timestamps", "outside the day"));
                }
            }
        }
        if need.typ {
            let m = row_col!(C_TYP);
            if m > TYPE_CUSTOM as u32 {
                return Err(self.corrupt("types", "bad event type"));
            }
            have[C_TYP] = true;
        }
        if need.pv {
            u32col!(C_FPV, nfr);
            let cnt = &cols[C_FROWS];
            for (f, &x) in cols[C_FPV].iter().enumerate() {
                if x > cnt[f] {
                    return Err(self.corrupt("fragments", "more pageviews than rows"));
                }
            }
            have[C_FPV] = true;
        }
        if need.entry || need.exit {
            let pd = self.dict(DIM_PATH)?;
            if need.entry {
                u32col!(C_FENTRY, nfr);
                if max_u32(&cols[C_FENTRY]) as usize >= pd.n() {
                    return Err(self.corrupt("fragments", "bad entry page"));
                }
                have[C_FENTRY] = true;
            }
            if need.exit {
                u32col!(C_FEXIT, nfr);
                if max_u32(&cols[C_FEXIT]) as usize >= pd.n() {
                    return Err(self.corrupt("fragments", "bad exit page"));
                }
                have[C_FEXIT] = true;
            }
        }
        if need.stable {
            u32col!(C_STABLE, rows);
            if max_u32(&cols[C_STABLE]) as usize >= t.n_stable {
                return Err(self.corrupt("stable codes", "out of range"));
            }
            have[C_STABLE] = true;
        }
        for i in 0..NUM_DIMS {
            if need.dims & (1 << i) == 0 || need.pre_dims & (1 << i) != 0 {
                continue;
            }
            let d = self.dict(i)?;
            let m = row_col!(C_DIM0 + i);
            if m as usize >= d.n() {
                return Err(self.corrupt("codes", "out of range"));
            }
            have[C_DIM0 + i] = true;
        }
        let _ = dicts;
        let cols = &*cols;
        let pick = |c: usize, n: usize| -> &[u32] {
            if have[c] {
                &cols[c][..n]
            } else {
                &[]
            }
        };
        let mut dims: [&[u32]; NUM_DIMS] = [&[]; NUM_DIMS];
        for (i, d) in dims.iter_mut().enumerate() {
            *d = pick(C_DIM0 + i, rows);
        }
        Ok(Some(Block {
            sel: if has_sel { &sel[..] } else { &[] },
            rows,
            nf: nfr,
            first_frag: info.first_frag,
            frows: &frows[..nfr + 1],
            fuser: pick(C_FUSER, nfr),
            ffirst: if fl { &first[..nfr] } else { &[] },
            flast: if fl { &last[..nfr] } else { &[] },
            fpv: pick(C_FPV, nfr),
            fentry: pick(C_FENTRY, nfr),
            fexit: pick(C_FEXIT, nfr),
            ts: if need.ts { &ts[..rows] } else { &[] },
            typ: pick(C_TYP, rows),
            stable: pick(C_STABLE, rows),
            dims,
        }))
    }

    // ---- full columns: compaction and Scan, never cached ----

    pub fn ts_all(&self) -> Result<Vec<i64>> {
        let mut out = Vec::with_capacity(self.rows);
        self.blocks(&NeedSet { ts: true, ..Default::default() }, &mut |b| {
            out.extend_from_slice(b.ts);
            Ok(())
        })?;
        Ok(out)
    }

    pub fn typ_all(&self) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(self.rows);
        self.blocks(&NeedSet { typ: true, ..Default::default() }, &mut |b| {
            out.extend(b.typ.iter().map(|&t| t as u8));
            Ok(())
        })?;
        Ok(out)
    }

    pub fn users_all(&self) -> Result<Vec<Uuid>> {
        let mut out: Vec<Uuid> = Vec::with_capacity(self.v3.n_users);
        for i in 0..self.v3.n_chunks {
            let u = self.user_chunk(i)?;
            if let (Some(l), Some(f)) = (out.last(), u.first()) {
                if l >= f {
                    return Err(self.corrupt("users", "not sorted"));
                }
            }
            out.extend_from_slice(&u);
        }
        Ok(out)
    }

    pub fn frags_all(&self) -> Result<FragTable> {
        let users = self.users_all()?;
        let nf = self.n_frags();
        let mut t = FragTable {
            users: Arc::new(users),
            rows: Vec::with_capacity(nf + 1),
            user: Vec::with_capacity(nf),
            first: Vec::with_capacity(nf),
            last: Vec::with_capacity(nf),
            pv: Vec::with_capacity(nf),
            entry: Vec::with_capacity(nf),
            exit: Vec::with_capacity(nf),
        };
        let mut base = 0u32;
        let need = NeedSet { user: true, first_last: true, pv: true, entry: true, exit: true, ..Default::default() };
        self.blocks(&need, &mut |b| {
            for f in 0..b.nf {
                t.rows.push(base + b.frows[f]);
            }
            base += b.rows as u32;
            t.user.extend_from_slice(b.fuser);
            t.first.extend_from_slice(b.ffirst);
            t.last.extend_from_slice(b.flast);
            t.pv.extend_from_slice(b.fpv);
            t.entry.extend_from_slice(b.fentry);
            t.exit.extend_from_slice(b.fexit);
            Ok(())
        })?;
        t.rows.push(base);
        if base as usize != self.rows {
            return Err(self.corrupt("fragments", "rows do not cover the part"));
        }
        for f in 1..nf {
            if t.user[f] < t.user[f - 1] {
                return Err(self.corrupt("fragments", "users not ascending"));
            }
        }
        Ok(t)
    }

    pub fn dim_all(&self, i: usize) -> Result<(Arc<Vec<u32>>, Strs)> {
        let d = self.dict(i)?;
        let strs: Vec<Arc<str>> = (0..d.n()).map(|k| Arc::from(String::from_utf8_lossy(d.get(k)).as_ref())).collect();
        let mut out = Vec::with_capacity(self.rows);
        let mut need = NeedSet::default();
        need.dim(i);
        self.blocks(&need, &mut |b| {
            out.extend_from_slice(b.dims[i]);
            Ok(())
        })?;
        Ok((Arc::new(out), Arc::new(strs)))
    }

    pub fn stable_all(&self) -> Result<(Arc<Vec<u32>>, Arc<Vec<Uuid>>)> {
        let d = self.stable_dict()?;
        let mut out = Vec::with_capacity(self.rows);
        self.blocks(&NeedSet { stable: true, ..Default::default() }, &mut |b| {
            out.extend_from_slice(b.stable);
            Ok(())
        })?;
        Ok((Arc::new(out), Arc::new(d)))
    }
}

pub use enc::Codec as PartCodec;
