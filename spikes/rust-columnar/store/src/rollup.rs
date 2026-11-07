//! Per-day rollups written with each part (Go: rollup.go). Edge fragments are never folded into the
//! session counters: the query looks each one up in the stitch. Visitors are exact via user lists.

use crate::enc::{decode_u32s, decode_u64s, encode_u32s, encode_u64s, Codec};
use crate::error::{Error, Result};
use crate::event::*;
use crate::part::{EdgeTable, Part, PS_ROLL0};
use crate::query::*;
use crate::scan::{finish_partial, group_pairs, compile_filters, Mode, Partial, PooledScan, ValueDim, ViewPlan};
use crate::stitch::Stitch;
use crate::tz::zone_spans;
use crate::varint::{put_uvarint, uvarint};
use crate::view::{BlockBuf, FragTable, PooledBuf, Strs, View};
use std::sync::atomic::Ordering;
use std::sync::Arc;

pub const ROLLUP_DIMS: [usize; 11] = [
    DIM_PATH,
    DIM_REF_HOST,
    DIM_COUNTRY,
    DIM_CITY,
    DIM_OS,
    DIM_BROWSER,
    DIM_DEVICE,
    DIM_UTM_MEDIUM,
    DIM_UTM_SOURCE,
    DIM_UTM_CAMPAIGN,
    DIM_EVENT_NAME,
];
pub const ROLL_ALL: usize = ROLLUP_DIMS.len();
pub const ROLL_ENTRY: usize = ROLL_ALL + 1;
pub const ROLL_EXIT: usize = ROLL_ALL + 2;
pub const NUM_ROLLS: usize = ROLL_ALL + 3;

pub fn rollup_of_dim(dim: usize) -> Option<usize> {
    ROLLUP_DIMS.iter().position(|&d| d == dim)
}

pub struct RollupBuilder {
    pv: Vec<u32>,
    ev: Vec<u32>,
    sess: Vec<u32>,
    bounce: Vec<u32>,
    dur: Vec<u64>,
    last_frag: Vec<i32>,
    last_user: Vec<i32>,
    users: Vec<u64>,
    edges: Vec<u64>,
}

impl RollupBuilder {
    fn new(n: usize) -> Self {
        RollupBuilder { pv: vec![0; n], ev: vec![0; n], sess: vec![0; n], bounce: vec![0; n], dur: vec![0; n], last_frag: vec![-1; n], last_user: vec![-1; n], users: vec![], edges: vec![] }
    }

    /// The two sections: counters, and the user lists (uvarint deltas per code).
    pub fn encode(&self) -> (Vec<u8>, Vec<u8>) {
        let n = self.pv.len();
        let pos: Vec<i32> = (0..n as i32).collect();
        let (uoff, uvals) = group_pairs(&self.users, &pos, n);
        let (eoff, evals) = group_pairs(&self.edges, &pos, n);
        let mut lists = vec![];
        let mut poff = vec![0u32; n + 1];
        for c in 0..n {
            let mut prev = 0u32;
            for &u in &uvals[uoff[c] as usize..uoff[c + 1] as usize] {
                put_uvarint(&mut lists, u.wrapping_sub(prev) as u64);
                prev = u;
            }
            poff[c + 1] = lists.len() as u32;
        }
        let mut b = vec![];
        put_uvarint(&mut b, n as u64);
        put_uvarint(&mut b, evals.len() as u64);
        let mut e = vec![];
        let mut col = |b: &mut Vec<u8>, vals: &[u32]| {
            e.clear();
            encode_u32s(&mut e, vals, Codec::Packed);
            put_uvarint(b, e.len() as u64);
            b.extend_from_slice(&e);
        };
        col(&mut b, &self.pv);
        col(&mut b, &self.ev);
        col(&mut b, &self.sess);
        col(&mut b, &self.bounce);
        let mut e64 = vec![];
        encode_u64s(&mut e64, &self.dur);
        put_uvarint(&mut b, e64.len() as u64);
        b.extend_from_slice(&e64);
        col(&mut b, &poff);
        col(&mut b, &eoff);
        col(&mut b, &evals);
        (b, lists)
    }
}

fn build_one(ft: &FragTable, typ: &[u8], edges: &EdgeTable, codes: Option<&[u32]>, n: usize) -> RollupBuilder {
    let mut rb = RollupBuilder::new(n);
    let mut ei = 0;
    for f in 0..ft.n() {
        let mut edge = -1i64;
        if ei < edges.n() && edges.frag[ei] as usize == f {
            edge = ei as i64;
            ei += 1;
        }
        let u = ft.user[f] as i32;
        for x in ft.rows[f] as usize..ft.rows[f + 1] as usize {
            let c = codes.map(|cs| cs[x]).unwrap_or(0) as usize;
            if typ[x] != TYPE_PAGEVIEW {
                rb.ev[c] += 1;
                continue;
            }
            rb.pv[c] += 1;
            if rb.last_user[c] != u {
                rb.last_user[c] = u;
                rb.users.push((c as u64) << 32 | u as u32 as u64);
            }
            if rb.last_frag[c] != f as i32 {
                rb.last_frag[c] = f as i32;
                if edge >= 0 {
                    rb.edges.push((c as u64) << 32 | edge as u64);
                } else {
                    rb.sess[c] += 1;
                    rb.dur[c] = rb.dur[c].wrapping_add((ft.last[f] - ft.first[f]) as u64);
                    if ft.pv[f] == 1 {
                        rb.bounce[c] += 1;
                    }
                }
            }
        }
    }
    rb
}

fn build_frag(ft: &FragTable, edges: &EdgeTable, codes: &[u32], n: usize) -> RollupBuilder {
    let mut rb = RollupBuilder::new(n);
    let mut ei = 0;
    for f in 0..ft.n() {
        if ei < edges.n() && edges.frag[ei] as usize == f {
            ei += 1; // decided at query time: a chained fragment takes the chain's entry and exit
            continue;
        }
        let c = codes[f] as usize;
        rb.pv[c] = rb.pv[c].wrapping_add(ft.pv[f]);
        rb.ev[c] = rb.ev[c].wrapping_add(ft.rows[f + 1] - ft.rows[f] - ft.pv[f]);
        if ft.pv[f] == 0 {
            continue;
        }
        if rb.last_user[c] != ft.user[f] as i32 {
            rb.last_user[c] = ft.user[f] as i32;
            rb.users.push((c as u64) << 32 | ft.user[f] as u64);
        }
        rb.sess[c] += 1;
        rb.dur[c] = rb.dur[c].wrapping_add((ft.last[f] - ft.first[f]) as u64);
        if ft.pv[f] == 1 {
            rb.bounce[c] += 1;
        }
    }
    rb
}

/// All rollups of a day from its sorted rows, one thread per rollup (as Go's goroutines).
pub fn build_rollups(ft: &FragTable, typ: &[u8], edges: &EdgeTable, dims: &[Arc<Vec<u32>>], dicts: &[Strs]) -> Vec<RollupBuilder> {
    std::thread::scope(|s| {
        let mut hs = Vec::with_capacity(NUM_ROLLS);
        for &d in ROLLUP_DIMS.iter() {
            let codes: &[u32] = &dims[d];
            let n = dicts[d].len();
            hs.push(s.spawn(move || build_one(ft, typ, edges, Some(codes), n)));
        }
        hs.push(s.spawn(move || build_one(ft, typ, edges, None, 1)));
        let np = dicts[DIM_PATH].len();
        hs.push(s.spawn(move || build_frag(ft, edges, &ft.entry, np)));
        hs.push(s.spawn(move || build_frag(ft, edges, &ft.exit, np)));
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    })
}

/// A decoded counters section.
pub struct RollupTable {
    pub n: usize,
    pub pv: Vec<u32>,
    pub ev: Vec<u32>,
    pub sess: Vec<u32>,
    pub bounce: Vec<u32>,
    pub dur: Vec<u64>,
    pub poff: Vec<u32>,
    pub eoff: Vec<u32>,
    pub eids: Vec<u32>,
}

const ERR_ROLLUP: &str = "bad rollup";

/// Checks everything a query will index with. n_edges < 0: the edges are not needed.
pub fn decode_rollup(mut b: &[u8], want_n: usize, n_edges: i64, list_len: usize) -> std::result::Result<RollupTable, &'static str> {
    let (n, k) = uvarint(b);
    if k <= 0 || n != want_n as u64 {
        return Err(ERR_ROLLUP);
    }
    b = &b[k as usize..];
    let (ne, k) = uvarint(b);
    if k <= 0 || ne > (b.len() as u64) * 64 {
        return Err(ERR_ROLLUP);
    }
    if n_edges >= 0 && ne > (n_edges as u64).wrapping_mul(want_n.max(1) as u64) {
        return Err(ERR_ROLLUP);
    }
    b = &b[k as usize..];
    let n = n as usize;
    let ne = ne as usize;
    let mut next = || -> Option<&[u8]> {
        let (l, k) = uvarint(b);
        if k <= 0 || l > (b.len() - k as usize) as u64 {
            return None;
        }
        let k = k as usize;
        let e = &b[k..k + l as usize];
        b = &b[k + l as usize..];
        Some(e)
    };
    let mut col = |len: usize| -> std::result::Result<Vec<u32>, &'static str> {
        let mut v = vec![0u32; len];
        let e = next().ok_or(ERR_ROLLUP)?;
        decode_u32s(e, &mut v).map_err(|_| ERR_ROLLUP)?;
        Ok(v)
    };
    let pv = col(n)?;
    let ev = col(n)?;
    let sess = col(n)?;
    let bounce = col(n)?;
    drop(col);
    let mut dur = vec![0u64; n];
    let e = next().ok_or(ERR_ROLLUP)?;
    decode_u64s(e, &mut dur).map_err(|_| ERR_ROLLUP)?;
    let mut col = |len: usize| -> std::result::Result<Vec<u32>, &'static str> {
        let mut v = vec![0u32; len];
        let e = next().ok_or(ERR_ROLLUP)?;
        decode_u32s(e, &mut v).map_err(|_| ERR_ROLLUP)?;
        Ok(v)
    };
    let poff = col(n + 1)?;
    let eoff = col(n + 1)?;
    let eids = col(ne)?;
    drop(col);
    if !b.is_empty() || poff[0] != 0 || eoff[0] != 0 || poff[n] as usize != list_len || eoff[n] as usize != ne {
        return Err(ERR_ROLLUP);
    }
    for i in 0..n {
        if poff[i] > poff[i + 1] || eoff[i] > eoff[i + 1] {
            return Err(ERR_ROLLUP);
        }
    }
    if n_edges >= 0 && eids.iter().any(|&x| x as i64 >= n_edges) {
        return Err(ERR_ROLLUP);
    }
    Ok(RollupTable { n, pv, ev, sess, bounce, dur, poff, eoff, eids })
}

/// The user lists of a rollup partial: decoded only for groups that reach the result.
pub struct LazyUsers<'a> {
    pub lists: Vec<u8>,
    pub offs: Vec<i32>,
    pub poff: Vec<u32>,
    pub gmap: Option<&'a [u32]>,
    pub n_users: u32,
}

impl LazyUsers<'_> {
    pub fn each(&self, i: i32, mut f: impl FnMut(u32)) -> Result<()> {
        let c = self.offs[i as usize];
        if c < 0 {
            return Ok(());
        }
        let c = c as usize;
        let b = &self.lists[self.poff[c] as usize..self.poff[c + 1] as usize];
        let mut u = 0u64;
        let mut off = 0;
        while off < b.len() {
            let (d, k) = uvarint(&b[off..]);
            if k <= 0 {
                return Err(Error::msg(ERR_ROLLUP));
            }
            off += k as usize;
            u = u.wrapping_add(d);
            if u >= self.n_users as u64 {
                return Err(Error::msg(ERR_ROLLUP));
            }
            match &self.gmap {
                Some(m) => f(m[u as usize]),
                None => f(u as u32),
            }
        }
        Ok(())
    }
}

fn part_corrupt(p: &Part, e: &str) -> Error {
    Error::part(format!("{}: {e}", p.path))
}

/// Answers one whole day from its rollups; None when it cannot.
pub fn rollup_view<'a>(c: &Compiled, v: &View, st: Option<&Stitch>, gmap: Option<&'a [u32]>, vp: &ViewPlan) -> Result<Option<Partial<'a>>> {
    let Some(p) = v.as_part() else { return Ok(None) };
    if !crate::config::use_rollups() {
        return Ok(None);
    }
    let q = &c.q;
    let day_start = p.day * DAY_US;
    if q.from > day_start || q.to < day_start + DAY_US {
        return Ok(None);
    }
    let rollable = |dim: &str| dim_index(dim).and_then(rollup_of_dim).is_some();
    if q.filters.len() > 1 || (q.filters.len() == 1 && !rollable(&q.filters[0].dim)) {
        return Ok(None);
    }
    let g = q.group_by.as_str();
    if c.unit == 0 && !g.is_empty() && g != "entry_page" && g != "exit_page" && !rollable(g) {
        return Ok(None);
    }
    let (row_f, frag_f, none) = compile_filters(vp, &q.filters)?;
    if none {
        crate::config::ROLLUP_HITS.fetch_add(1, Ordering::Relaxed);
        return Ok(Some(Partial::default()));
    }
    if !frag_f.is_empty() || row_f.len() > 1 {
        return Ok(None);
    }
    let filter = row_f.first();
    if let Some(f) = filter {
        if f.remap.is_some() || rollup_of_dim(f.dim).is_none() {
            return Ok(None);
        }
    }
    let mut group: Option<ValueDim> = None;
    let mut bucket = 0i64;
    let mut only: i64 = -1;
    if c.unit != 0 {
        let spans = zone_spans(&c.loc, day_start, day_start + DAY_US);
        let mut t = day_start;
        for (i, sp) in spans.iter().enumerate() {
            let a = floor_local(t + sp.off, c.unit);
            let z = floor_local(sp.end - 1 + sp.off, c.unit);
            if a != z || (i > 0 && a != bucket) {
                return Ok(None);
            }
            bucket = a;
            t = sp.end;
        }
    } else if !q.group_by.is_empty() {
        group = Some(vp.resolve(&q.group_by)?);
    }
    let mut n_slots = 1usize;
    let r: usize;
    match &group {
        None => {
            let mut rr = ROLL_ALL;
            if let Some(f) = filter {
                // One value only: over several, a session or user in two of them would count twice.
                for (code, &ok) in f.allowed.iter().enumerate() {
                    if ok {
                        if only >= 0 {
                            return Ok(None);
                        }
                        only = code as i64;
                    }
                }
                rr = rollup_of_dim(f.dim).unwrap();
            }
            r = rr;
        }
        Some(g) if g.dim < 0 => {
            if filter.is_some() {
                return Ok(None);
            }
            r = if g.exit { ROLL_EXIT } else { ROLL_ENTRY };
            n_slots = g.n;
        }
        Some(g) => {
            let gd = g.dim as usize;
            if g.remap.is_some() || rollup_of_dim(gd).is_none() || filter.map(|f| f.dim != gd).unwrap_or(false) {
                return Ok(None);
            }
            r = rollup_of_dim(gd).unwrap();
            n_slots = g.n;
        }
    }
    let want_v = c.metrics & M_VISITORS != 0;
    let want_s = c.metrics & M_SESSIONS != 0;
    let want_p = c.metrics & M_PAGEVIEWS != 0;
    let want_e = c.metrics & M_EVENTS != 0;
    let mut edges: Arc<EdgeTable> = Arc::new(EdgeTable::default());
    let mut n_edges: i64 = -1;
    if want_s || r == ROLL_ENTRY || r == ROLL_EXIT {
        edges = p.edges()?;
        n_edges = edges.n() as i64;
    }
    let n_users = p.v3.n_users;
    let mut want_n = 1usize;
    if r == ROLL_ENTRY || r == ROLL_EXIT {
        want_n = p.dict(DIM_PATH)?.n();
        if n_slots < want_n {
            return Err(part_corrupt(p, ERR_ROLLUP));
        }
    } else if r != ROLL_ALL {
        want_n = p.dict(ROLLUP_DIMS[r])?.n();
    }
    if only >= want_n as i64 || group.as_ref().map(|g| g.dim >= 0 && n_slots != want_n).unwrap_or(false) {
        return Err(part_corrupt(p, ERR_ROLLUP));
    }
    let lsec = PS_ROLL0 + 2 * r + 1;
    let mut lists: Option<Vec<u8>> = None;
    if p.v3.secs[lsec].clen > 0 && want_v {
        let mut bb = BlockBuf::default();
        let BlockBuf { raw, dec, .. } = &mut bb;
        let s = p.read_sec(lsec, raw, dec)?;
        lists = Some(s.to_vec());
    }
    let t = {
        let mut buf = PooledBuf::get();
        let BlockBuf { raw, dec, .. } = &mut *buf;
        let counters = p.read_sec(PS_ROLL0 + 2 * r, raw, dec)?;
        decode_rollup(counters, want_n, n_edges, p.v3.secs[lsec].raw_len as usize).map_err(|e| part_corrupt(p, e))?
    };

    let mut sc = PooledScan::get();
    sc.reset(n_slots);
    let chain = st.and_then(|s| s.chain_of.get(&p.id));
    let chain_at = |f: i32| -> isize {
        match chain {
            None => -1,
            Some(ch) => match ch.frag.binary_search(&f) {
                Ok(i) => i as isize,
                Err(_) => -1,
            },
        }
    };
    let mut lazy_code = vec![-1i32; n_slots];
    {
        let sc = &mut *sc;
        let add_edge_session = |sc: &mut crate::scan::ScanState, slot: usize, e: usize| {
            let ci = chain_at(edges.frag[e]);
            sc.touched[slot] = true;
            if ci >= 0 {
                sc.chain_pairs.push((slot as u64) << 32 | chain.unwrap().chain[ci as usize] as u32 as u64);
                return;
            }
            sc.sess[slot] += 1;
            sc.dur[slot] += edges.last[e] - edges.first[e];
            if edges.pv[e] == 1 {
                sc.bounce[slot] += 1;
            }
        };
        for code in 0..t.n {
            let mut slot = code;
            if group.is_none() {
                slot = 0;
                if only >= 0 && code as i64 != only {
                    continue;
                }
            } else if let Some(f) = filter {
                if !f.allowed[code] {
                    continue;
                }
            }
            if want_e && t.ev[code] > 0 {
                sc.ev[slot] = t.ev[code] as i64;
                sc.touched[slot] = true;
            }
            if t.pv[code] == 0 && t.eoff[code] == t.eoff[code + 1] {
                continue;
            }
            if want_p && t.pv[code] > 0 {
                sc.pv[slot] = t.pv[code] as i64;
                sc.touched[slot] = true;
            }
            if want_v && t.poff[code] < t.poff[code + 1] {
                lazy_code[slot] = code as i32;
                sc.touched[slot] = true;
            }
            if want_s {
                if t.sess[code] > 0 {
                    sc.sess[slot] += t.sess[code] as i64;
                    sc.bounce[slot] += t.bounce[code] as i64;
                    sc.dur[slot] += t.dur[code] as i64;
                    sc.touched[slot] = true;
                }
                for &e in &t.eids[t.eoff[code] as usize..t.eoff[code + 1] as usize] {
                    add_edge_session(sc, slot, e as usize);
                }
            }
        }
        if let Some(g) = group.as_ref().filter(|g| g.dim < 0) {
            for e in 0..edges.n() {
                let ci = chain_at(edges.frag[e]);
                let slot = if ci >= 0 {
                    g.ovr.as_ref().unwrap()[ci as usize] as usize
                } else if g.exit {
                    edges.exit[e] as usize
                } else {
                    edges.entry[e] as usize
                };
                if slot >= n_slots {
                    return Err(part_corrupt(p, ERR_ROLLUP));
                }
                if want_e && edges.rows[e] > edges.pv[e] {
                    sc.ev[slot] += (edges.rows[e] - edges.pv[e]) as i64;
                    sc.touched[slot] = true;
                }
                if edges.pv[e] == 0 {
                    continue;
                }
                if want_p {
                    sc.pv[slot] += edges.pv[e] as i64;
                    sc.touched[slot] = true;
                }
                if want_v {
                    let mut gu = edges.ucode[e];
                    if gu as usize >= n_users {
                        return Err(part_corrupt(p, ERR_ROLLUP));
                    }
                    if let Some(m) = gmap {
                        gu = m[gu as usize];
                    }
                    sc.pairs.push((slot as u64) << 32 | gu as u64);
                    sc.touched[slot] = true;
                }
                if want_s {
                    if ci >= 0 {
                        sc.chain_pairs.push((slot as u64) << 32 | chain.unwrap().chain[ci as usize] as u32 as u64);
                    } else {
                        sc.sess[slot] += 1;
                        sc.dur[slot] += edges.last[e] - edges.first[e];
                        if edges.pv[e] == 1 {
                            sc.bounce[slot] += 1;
                        }
                    }
                    sc.touched[slot] = true;
                }
            }
        }
    }
    let mode = match &group {
        None if c.unit != 0 => Mode::Time,
        None => Mode::None,
        Some(g) if g.dim < 0 => Mode::Frag,
        Some(_) => Mode::Row,
    };
    let mut out = finish_partial(c, group.map(Arc::new), mode, bucket, n_slots, &sc);
    if want_v {
        if let Some(lists) = lists {
            let offs = out.order.iter().map(|&sl| lazy_code[sl as usize]).collect();
            out.lazy = Some(LazyUsers { lists, offs, poff: t.poff, gmap, n_users: n_users as u32 });
        }
    }
    crate::config::ROLLUP_HITS.fetch_add(1, Ordering::Relaxed);
    Ok(Some(out))
}
