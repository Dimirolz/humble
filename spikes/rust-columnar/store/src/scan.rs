//! The scan engine (Go: scan.go): per-view plans, one view's aggregation, and the merge of views.

use crate::error::{Error, Result};
use crate::event::*;
use crate::json::prop_value;
use crate::part::StrDict;
use crate::query::*;
use crate::rollup::{rollup_view, LazyUsers};
use crate::stitch::{Stitch, ViewChains};
use crate::tz::{zone_spans, ZoneSpan};
use crate::view::{grow, Block, NeedSet, View};
use parking_lot::Mutex;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

// ---- per-view plan ----

pub enum Values {
    Dict(Arc<StrDict>),
    List(Vec<String>),
    Chain(Arc<StrDict>, Vec<Arc<[u8]>>),
}

/// A dimension as seen in one view: codes over a dictionary, plus chain overrides for entry/exit
/// pages (strings from other days get codes after the view's own dictionary).
pub struct ValueDim {
    pub dim: isize, // row dimension index; -1 for a fragment dimension
    pub exit: bool,
    pub n: usize,
    pub values: Values,
    pub ovr: Option<Vec<u32>>,
    pub remap: Option<Vec<u32>>,
}

impl ValueDim {
    #[inline]
    pub fn value(&self, i: usize) -> &[u8] {
        match &self.values {
            Values::Dict(d) => d.get(i),
            Values::List(v) => v[i].as_bytes(),
            Values::Chain(d, extra) => {
                if i < d.n() {
                    d.get(i)
                } else {
                    &extra[i - d.n()]
                }
            }
        }
    }
}

pub struct ViewPlan<'a> {
    pub v: &'a View,
    pub st: Option<&'a Stitch>,
    pub chain: Option<&'a ViewChains>,
}

fn prop_skippable(raw: &[u8], quoted: &[u8]) -> bool {
    !contains(raw, quoted) && !raw.contains(&b'\\')
}

impl ViewPlan<'_> {
    pub fn resolve(&self, dim: &str) -> Result<ValueDim> {
        if let Some(i) = dim_index(dim) {
            let d = self.v.dict(i)?;
            return Ok(ValueDim { dim: i as isize, exit: false, n: d.n(), values: Values::Dict(d), ovr: None, remap: None });
        }
        if let Some(key) = dim.strip_prefix("prop:") {
            let d = self.v.dict(DIM_PROPS)?;
            let quoted = format!("\"{key}\"");
            let mut vals = vec![String::new()];
            let mut seen: HashMap<String, u32> = HashMap::from([(String::new(), 0)]);
            let mut remap = vec![0u32; d.n()];
            for (i, r) in remap.iter_mut().enumerate() {
                let raw = d.get(i);
                if raw.is_empty() || prop_skippable(raw, quoted.as_bytes()) {
                    continue;
                }
                let s = prop_value(raw, key);
                *r = match seen.get(&s) {
                    Some(&c) => c,
                    None => {
                        let c = vals.len() as u32;
                        seen.insert(s.clone(), c);
                        vals.push(s);
                        c
                    }
                };
            }
            return Ok(ValueDim { dim: DIM_PROPS as isize, exit: false, n: vals.len(), values: Values::List(vals), ovr: None, remap: Some(remap) });
        }
        if dim == "entry_page" || dim == "exit_page" {
            let d = self.v.dict(DIM_PATH)?;
            let exit = dim == "exit_page";
            let n = d.n();
            let Some(chain) = self.chain else {
                return Ok(ValueDim { dim: -1, exit, n, values: Values::Dict(d), ovr: None, remap: None });
            };
            let st = self.st.unwrap();
            let mut extra: HashMap<&[u8], u32> = HashMap::new();
            let mut strs: Vec<Arc<[u8]>> = vec![];
            let mut ovr = vec![0u32; chain.chain.len()];
            for (i, &c) in chain.chain.iter().enumerate() {
                let ch = &st.chains[c as usize];
                let s = if exit { &ch.exit } else { &ch.entry };
                let code = match extra.get(&s[..]) {
                    Some(&c) => c,
                    None => {
                        let code = (n + strs.len()) as u32;
                        strs.push(s.clone());
                        extra.insert(&s[..], code);
                        code
                    }
                };
                ovr[i] = code;
            }
            return Ok(ValueDim { dim: -1, exit, n: n + strs.len(), values: Values::Chain(d, strs), ovr: Some(ovr), remap: None });
        }
        Err(Error::msg(format!("unknown dimension {dim:?}")))
    }
}

pub struct RowFilter {
    pub dim: usize,
    pub remap: Option<Vec<u32>>,
    pub allowed: Vec<bool>,
}

pub struct FragFilter {
    pub exit: bool,
    pub ovr: Option<Vec<u32>>,
    pub allowed: Vec<bool>,
}

pub fn compile_filters(vp: &ViewPlan, filters: &[Filter]) -> Result<(Vec<RowFilter>, Vec<FragFilter>, bool)> {
    let mut row_f = vec![];
    let mut frag_f = vec![];
    for f in filters {
        let vd = vp.resolve(&f.dim)?;
        let mut allowed = vec![false; vd.n];
        let (mut any_ok, mut all_ok) = (false, true);
        for (i, a) in allowed.iter_mut().enumerate() {
            let ok = match_value(&f.op, f.vals(), vd.value(i))?;
            *a = ok;
            any_ok |= ok;
            all_ok &= ok;
        }
        if !any_ok {
            return Ok((vec![], vec![], true));
        }
        if all_ok {
            continue;
        }
        if vd.dim < 0 {
            frag_f.push(FragFilter { exit: vd.exit, ovr: vd.ovr, allowed });
        } else {
            row_f.push(RowFilter { dim: vd.dim as usize, remap: vd.remap, allowed });
        }
    }
    Ok((row_f, frag_f, false))
}

fn filter_needs(need: &mut NeedSet, row_f: &[RowFilter], frag_f: &[FragFilter]) {
    for x in row_f {
        need.dim(x.dim);
    }
    for x in frag_f {
        if x.exit {
            need.exit = true
        } else {
            need.entry = true
        }
    }
}

// ---- one view's result ----

/// The groups of one view, sorted by key (or bucket), as flat arrays.
#[derive(Default)]
pub struct Partial<'a> {
    pub n: usize,
    pub group: Option<Arc<ValueDim>>,
    pub keyed: bool,
    pub order: Vec<i32>, // the slot of each group
    pub buckets: Vec<i64>,
    pub pv: Vec<i64>,
    pub ev: Vec<i64>,
    pub sess: Vec<i64>,
    pub bounce: Vec<i64>,
    pub dur: Vec<i64>,
    pub uoff: Vec<u32>,
    pub users: Vec<u32>,
    pub coff: Option<Vec<u32>>,
    pub chains: Vec<i32>,
    pub lazy: Option<LazyUsers<'a>>,
}

impl Partial<'_> {
    #[inline]
    pub fn key(&self, i: usize) -> &[u8] {
        match (&self.group, self.keyed) {
            (Some(g), true) => g.value(self.order[i] as usize),
            _ => b"",
        }
    }
}

/// The reusable per-worker memory of a scan.
#[derive(Default)]
pub struct ScanState {
    pub pv: Vec<i64>,
    pub ev: Vec<i64>,
    pub sess: Vec<i64>,
    pub bounce: Vec<i64>,
    pub dur: Vec<i64>,
    pub last_frag: Vec<i32>,
    pub last_user: Vec<i32>,
    pub touched: Vec<bool>,
    pub pairs: Vec<u64>,
    pub chain_pairs: Vec<u64>,
    pub tmp: Vec<u32>,
}

thread_local! {
    static SCAN_POOL: RefCell<Vec<Box<ScanState>>> = const { RefCell::new(Vec::new()) };
}

pub struct PooledScan(Option<Box<ScanState>>);
impl PooledScan {
    pub fn get() -> PooledScan {
        PooledScan(Some(SCAN_POOL.with(|p| p.borrow_mut().pop()).unwrap_or_default()))
    }
}
impl std::ops::Deref for PooledScan {
    type Target = ScanState;
    fn deref(&self) -> &ScanState {
        self.0.as_ref().unwrap()
    }
}
impl std::ops::DerefMut for PooledScan {
    fn deref_mut(&mut self) -> &mut ScanState {
        self.0.as_mut().unwrap()
    }
}
impl Drop for PooledScan {
    fn drop(&mut self) {
        if let Some(b) = self.0.take() {
            SCAN_POOL.with(|p| {
                let mut p = p.borrow_mut();
                if p.len() < 2 {
                    p.push(b)
                }
            });
        }
    }
}

pub fn grow_i64_clear(s: &mut Vec<i64>, n: usize) {
    if s.capacity() < n {
        *s = Vec::with_capacity(n + n / 4);
    }
    s.clear();
    s.resize(n, 0);
}

impl ScanState {
    /// Sizes and clears the per-slot state.
    pub fn reset(&mut self, n_slots: usize) {
        grow_i64_clear(&mut self.pv, n_slots);
        grow_i64_clear(&mut self.ev, n_slots);
        grow_i64_clear(&mut self.sess, n_slots);
        grow_i64_clear(&mut self.bounce, n_slots);
        grow_i64_clear(&mut self.dur, n_slots);
        for v in [&mut self.last_frag, &mut self.last_user] {
            v.clear();
            v.resize(n_slots, -1);
        }
        self.touched.clear();
        self.touched.resize(n_slots, false);
        self.pairs.clear();
        self.chain_pairs.clear();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    None,
    Row,
    Frag,
    Time,
}

/// Aggregates one view. gmap translates the view's user codes to dense numbers.
pub fn scan_view<'a>(c: &Compiled, v: &View, st: Option<&Stitch>, gmap: Option<&'a [u32]>) -> Result<Partial<'a>> {
    let q = &c.q;
    let day_start = v.day() * DAY_US;
    let whole = q.from <= day_start && q.to >= day_start + DAY_US;
    let vp = ViewPlan { v, st, chain: st.and_then(|s| s.chain_of.get(&v.id())) };
    if whole {
        if let Some(p) = rollup_view(c, v, st, gmap, &vp)? {
            return Ok(p);
        }
    }
    let (row_f, frag_f, none) = compile_filters(&vp, &q.filters)?;
    if none {
        return Ok(Partial::default());
    }
    let mut mode = Mode::None;
    let mut spans: Vec<ZoneSpan> = vec![];
    let mut key_min = 0i64;
    let mut group: Option<Arc<ValueDim>> = None;
    let mut n_slots = 1usize;
    if c.unit != 0 {
        mode = Mode::Time;
        spans = zone_spans(&c.loc, day_start, day_start + DAY_US);
        let mut t = day_start;
        let mut key_max = -1i64 << 62;
        key_min = 1 << 62;
        for sp in &spans {
            let a = floor_local(t + sp.off, c.unit);
            let b = floor_local(sp.end - 1 + sp.off, c.unit);
            key_min = key_min.min(a);
            key_max = key_max.max(b);
            t = sp.end;
        }
        n_slots = ((key_max - key_min) / c.unit + 1) as usize;
    } else if !q.group_by.is_empty() {
        let g = vp.resolve(&q.group_by)?;
        n_slots = g.n;
        mode = if g.dim < 0 { Mode::Frag } else { Mode::Row };
        group = Some(Arc::new(g));
    }
    let want_v = c.metrics & M_VISITORS != 0;
    let want_s = c.metrics & M_SESSIONS != 0;
    let want_p = c.metrics & M_PAGEVIEWS != 0;
    let want_e = c.metrics & M_EVENTS != 0;

    let mut need = NeedSet { typ: true, ts: !whole || mode == Mode::Time, first_last: !whole || want_s, pv: want_s, user: want_v, ..Default::default() };
    filter_needs(&mut need, &row_f, &frag_f);
    let gd = group.as_deref();
    match mode {
        Mode::Row => need.dim(gd.unwrap().dim as usize),
        Mode::Frag => {
            if gd.unwrap().exit {
                need.exit = true
            } else {
                need.entry = true
            }
        }
        _ => {}
    }

    let mut sc = PooledScan::get();
    sc.reset(n_slots);
    let ScanState { pv, ev: evs, sess, bounce, dur, last_frag, last_user, touched, pairs, chain_pairs, tmp } = &mut *sc;
    let (from, to) = (q.from, q.to);
    let single_zone = spans.len() == 1;
    let zone_off = if single_zone { spans[0].off } else { 0 };
    let (chain_frag, chain_id): (&[i32], &[i32]) = match vp.chain {
        Some(ch) => (&ch.frag, &ch.chain),
        None => (&[], &[]),
    };
    let mut ccur = 0usize;
    let has_f = !row_f.is_empty();
    let mut tables: Vec<Vec<u8>> = vec![];
    if has_f {
        for x in &row_f {
            need.pre_dims |= 1 << x.dim;
            let n = x.remap.as_ref().map(|r| r.len()).unwrap_or(x.allowed.len());
            let mut t = vec![0u8; n];
            for (code, o) in t.iter_mut().enumerate() {
                let k = x.remap.as_ref().map(|r| r[code] as usize).unwrap_or(code);
                if x.allowed[k] {
                    *o = 1;
                }
            }
            tables.push(t);
        }
    }
    let pre = |dims: &[&[u32]; NUM_DIMS], rows: usize, sel: &mut Vec<u32>| -> bool {
        grow(sel, rows);
        let n = select_rows(sel, dims[row_f[0].dim], &tables[0]);
        sel.truncate(n);
        for i in 1..row_f.len() {
            if sel.is_empty() {
                break;
            }
            let n = refine_rows(sel, dims[row_f[i].dim], &tables[i]);
            sel.truncate(n);
        }
        !sel.is_empty()
    };
    if has_f {
        need.pre = Some(&pre);
    }
    let unit = c.unit;
    let (mut blo, mut bhi, mut bslot) = (1i64, 0i64, 0usize);
    #[cfg(feature = "kernel")]
    let kfn = kernel::pick(has_f, mode, want_v, want_s, need.ts && !whole);
    #[cfg(feature = "kernel")]
    let mut kern = kernel::Kern {
        from, to, spans: &spans, single_zone, zone_off, unit, key_min, want_p, want_e,
        chain_frag, chain_id, ccur: 0, frag_f: &frag_f, gd, gmap, whole,
        pv, evs, sess, bounce, dur, last_frag, last_user, touched, pairs, chain_pairs,
        blo: 1, bhi: 0, bslot: 0,
    };
    v.blocks(&need, &mut |b: &Block| -> Result<()> {
        let sel = b.sel;
        #[cfg(not(feature = "kernel"))]
        let mut sel_cur = 0usize;
        let mut g_codes: &[u32] = &[];
        if mode == Mode::Row {
            let g = gd.unwrap();
            g_codes = b.dims[g.dim as usize];
            if let Some(remap) = &g.remap {
                grow(tmp, g_codes.len());
                if has_f {
                    // Only the selected rows are decoded, the others hold anything.
                    for &k in sel {
                        tmp[k as usize] = remap[g_codes[k as usize] as usize];
                    }
                } else {
                    for (o, &x) in tmp.iter_mut().zip(g_codes) {
                        *o = remap[x as usize];
                    }
                }
                g_codes = &tmp[..];
            }
        }
        #[cfg(not(feature = "kernel"))]
        {
        'frags: for f in 0..b.nf {
            let abs = (b.first_frag + f) as i32;
            let mut ch = -1i32;
            let mut ci = -1isize;
            while ccur < chain_frag.len() && chain_frag[ccur] < abs {
                ccur += 1;
            }
            if ccur < chain_frag.len() && chain_frag[ccur] == abs {
                ch = chain_id[ccur];
                ci = ccur as isize;
            }
            if !whole && (b.flast[f] < from || b.ffirst[f] >= to) {
                continue;
            }
            for x in &frag_f {
                let code = if ci >= 0 {
                    x.ovr.as_ref().unwrap()[ci as usize]
                } else if x.exit {
                    b.fexit[f]
                } else {
                    b.fentry[f]
                };
                if !x.allowed[code as usize] {
                    continue 'frags;
                }
            }
            let mut frag_slot = 0usize;
            if mode == Mode::Frag {
                let g = gd.unwrap();
                frag_slot = if ci >= 0 {
                    g.ovr.as_ref().unwrap()[ci as usize] as usize
                } else if g.exit {
                    b.fexit[f] as usize
                } else {
                    b.fentry[f] as usize
                };
            }
            let u = if want_v { b.fuser[f] as i32 } else { 0 };
            let (mut pa, mut pz) = (b.frows[f] as usize, b.frows[f + 1] as usize);
            if has_f {
                while sel_cur < sel.len() && (sel[sel_cur] as usize) < pa {
                    sel_cur += 1;
                }
                let mut e = sel_cur;
                while e < sel.len() && (sel[e] as usize) < pz {
                    e += 1;
                }
                pa = sel_cur;
                pz = e;
                sel_cur = e;
                if pa == pz {
                    continue;
                }
            }
            for pos in pa..pz {
                let r = if has_f { sel[pos] as usize } else { pos };
                let mut t = 0i64;
                if need.ts {
                    t = b.ts[r];
                    if !whole && (t < from || t >= to) {
                        continue;
                    }
                }
                let slot = match mode {
                    Mode::Row => g_codes[r] as usize,
                    Mode::Time => {
                        let mut off = zone_off;
                        if !single_zone {
                            for sp in &spans {
                                if t < sp.end {
                                    off = sp.off;
                                    break;
                                }
                            }
                        }
                        let lt = t + off;
                        if cfg!(feature = "bucket") {
                            // Stage B: rows of a fragment are close in time, so the bucket of the
                            // previous row usually holds: no division per row.
                            if lt < blo || lt >= bhi {
                                blo = floor_local(lt, unit);
                                bhi = blo + unit;
                                bslot = ((blo - key_min) / unit) as usize;
                            }
                            bslot
                        } else {
                            ((floor_local(lt, unit) - key_min) / unit) as usize
                        }
                    }
                    _ => frag_slot,
                };
                if b.typ[r] != TYPE_PAGEVIEW as u32 {
                    if want_e {
                        evs[slot] += 1;
                        touched[slot] = true;
                    }
                    continue;
                }
                if want_p {
                    pv[slot] += 1;
                    touched[slot] = true;
                }
                if want_v && last_user[slot] != u {
                    last_user[slot] = u;
                    let g = match gmap {
                        Some(m) => m[u as usize],
                        None => u as u32,
                    };
                    pairs.push((slot as u64) << 32 | g as u64);
                    touched[slot] = true;
                }
                if want_s && last_frag[slot] != abs {
                    last_frag[slot] = abs;
                    touched[slot] = true;
                    if ch >= 0 {
                        chain_pairs.push((slot as u64) << 32 | ch as u32 as u64);
                    } else {
                        sess[slot] += 1;
                        dur[slot] += b.flast[f] - b.ffirst[f];
                        if b.fpv[f] == 1 {
                            bounce[slot] += 1;
                        }
                    }
                }
            }
        }
        }
        #[cfg(feature = "kernel")]
        {
            let _ = (&mut ccur, &mut blo, &mut bhi, &mut bslot);
            (kfn)(&mut kern, b, g_codes);
        }
        Ok(())
    })?;
    Ok(finish_partial(c, group, mode, key_min, n_slots, &sc))
}

/// Collects the touched slots of a scan state, in key order.
pub fn finish_partial<'a>(c: &Compiled, group: Option<Arc<ValueDim>>, mode: Mode, key_min: i64, n_slots: usize, sc: &ScanState) -> Partial<'a> {
    let touched = &sc.touched[..n_slots];
    let mut order: Vec<i32> = Vec::with_capacity(64);
    for (sl, &t) in touched.iter().enumerate() {
        if t {
            order.push(sl as i32);
        }
    }
    let keyed = mode == Mode::Row || mode == Mode::Frag;
    if keyed {
        let g = group.as_deref().unwrap();
        // A dictionary's codes are in key order, except for prop values and chain strings.
        if g.remap.is_some() || g.ovr.is_some() {
            order.sort_by(|&a, &b| g.value(a as usize).cmp(g.value(b as usize)));
        }
    }
    let n = order.len();
    let mut p = Partial { n, keyed, ..Default::default() };
    if mode == Mode::Time {
        p.buckets = order.iter().map(|&sl| key_min + sl as i64 * c.unit).collect();
    }
    let mut pos = vec![0i32; n_slots];
    p.pv.reserve_exact(n);
    p.ev.reserve_exact(n);
    p.sess.reserve_exact(n);
    p.bounce.reserve_exact(n);
    p.dur.reserve_exact(n);
    for (i, &sl) in order.iter().enumerate() {
        let sl = sl as usize;
        p.pv.push(sc.pv[sl]);
        p.ev.push(sc.ev[sl]);
        p.sess.push(sc.sess[sl]);
        p.bounce.push(sc.bounce[sl]);
        p.dur.push(sc.dur[sl]);
        pos[sl] = i as i32;
    }
    let (uoff, users) = group_pairs(&sc.pairs, &pos, n);
    p.uoff = uoff;
    p.users = users;
    if !sc.chain_pairs.is_empty() {
        let (off, ids) = group_pairs(&sc.chain_pairs, &pos, n);
        p.coff = Some(off);
        p.chains = ids.into_iter().map(|x| x as i32).collect();
    }
    p.order = order;
    p.group = group;
    p
}

/// Writes the numbers of the rows whose code is allowed, without branching on the data.
#[inline]
pub fn select_rows(sel: &mut [u32], codes: &[u32], table: &[u8]) -> usize {
    let mut n = 0;
    for (r, &c) in codes.iter().enumerate() {
        sel[n] = r as u32;
        n += table[c as usize] as usize;
    }
    n
}

/// Keeps the selected rows whose code is allowed.
#[inline]
pub fn refine_rows(sel: &mut [u32], codes: &[u32], table: &[u8]) -> usize {
    let mut n = 0;
    for i in 0..sel.len() {
        let r = sel[i];
        sel[n] = r;
        n += table[codes[r as usize] as usize] as usize;
    }
    n
}

/// A stable counting sort of (slot, value) pairs into per-group lists.
pub fn group_pairs(pairs: &[u64], pos: &[i32], n: usize) -> (Vec<u32>, Vec<u32>) {
    let mut off = vec![0u32; n + 1];
    for &x in pairs {
        off[pos[(x >> 32) as usize] as usize + 1] += 1;
    }
    for i in 0..n {
        off[i + 1] += off[i];
    }
    let mut vals = vec![0u32; pairs.len()];
    let mut next = off[..n].to_vec();
    for &x in pairs {
        let g = pos[(x >> 32) as usize] as usize;
        vals[next[g] as usize] = x as u32;
        next[g] += 1;
    }
    (off, vals)
}

// ---- merging views ----

#[derive(Clone, Copy)]
pub struct GroupRef {
    pub p: i32,
    pub i: i32,
}

struct Cursor<'a> {
    p: i32,
    i: i32,
    key: &'a [u8],
    bkt: i64,
}

struct Candidate {
    r: Row,
    key: Vec<u8>,
    refs: Vec<GroupRef>,
}

/// a ranks after b
fn worse(ob: &str, a: &Row, ak: &[u8], b: &Row, bk: &[u8]) -> bool {
    let (x, y) = (metric_of(a, ob), metric_of(b, ob));
    if x != y {
        return x < y;
    }
    ak > bk
}

fn sift_down<T>(h: &mut [T], mut i: usize, less: &impl Fn(&T, &T) -> bool) {
    let n = h.len();
    loop {
        let l = 2 * i + 1;
        if l >= n {
            return;
        }
        let mut j = l;
        if l + 1 < n && less(&h[l + 1], &h[l]) {
            j = l + 1;
        }
        if !less(&h[j], &h[i]) {
            return;
        }
        h.swap(i, j);
        i = j;
    }
}

fn sift_up<T>(h: &mut [T], mut i: usize, less: &impl Fn(&T, &T) -> bool) {
    while i > 0 {
        let p = (i - 1) / 2;
        if !less(&h[i], &h[p]) {
            return;
        }
        h.swap(i, p);
        i = p;
    }
}

fn heap_pop<T>(h: &mut Vec<T>, less: &impl Fn(&T, &T) -> bool) -> T {
    let last = h.len() - 1;
    h.swap(0, last);
    let x = h.pop().unwrap();
    sift_down(h, 0, less);
    x
}

/// Counts distinct numbers among lists with a scratch bitset, leaving it clear again.
pub struct BitCount {
    words: Vec<u64>,
    seen: Vec<u32>,
}

impl BitCount {
    fn new(n_dense: usize) -> BitCount {
        BitCount { words: vec![0; n_dense / 64 + 1], seen: vec![] }
    }
    fn count(&mut self, parts: &[Partial<'_>], refs: &[GroupRef]) -> Result<i64> {
        let mut n = 0i64;
        let words = &mut self.words;
        let seen = &mut self.seen;
        seen.clear();
        for r in refs {
            let p = &parts[r.p as usize];
            let i = r.i as usize;
            for &g in &p.users[p.uoff[i] as usize..p.uoff[i + 1] as usize] {
                let (w, m) = ((g >> 6) as usize, 1u64 << (g & 63));
                let x = words[w];
                n += ((!x & m) >> (g & 63)) as i64;
                words[w] = x | m;
            }
            if let Some(l) = &p.lazy {
                l.each(r.i, |g| {
                    let (w, m) = ((g >> 6) as usize, 1u64 << (g & 63));
                    let x = words[w];
                    if x & m == 0 {
                        n += 1;
                        words[w] = x | m;
                        seen.push(w as u32);
                    }
                })?;
            }
        }
        for r in refs {
            let p = &parts[r.p as usize];
            let i = r.i as usize;
            for &g in &p.users[p.uoff[i] as usize..p.uoff[i + 1] as usize] {
                words[(g >> 6) as usize] = 0;
            }
        }
        for &w in seen.iter() {
            words[w as usize] = 0;
        }
        Ok(n)
    }
}

/// Merges the sorted groups of all views, keeping state only for groups that can reach the result.
pub fn merge_partials(c: &Compiled, st: Option<&Stitch>, parts: &[Partial], n_dense: usize) -> Result<Vec<Row>> {
    let time = c.unit != 0;
    let cur_less = |a: &Cursor, b: &Cursor| if time { a.bkt < b.bkt } else { a.key < b.key };
    let mut h: Vec<Cursor> = Vec::with_capacity(parts.len());
    for (pi, p) in parts.iter().enumerate() {
        if p.n > 0 {
            h.push(Cursor { p: pi as i32, i: 0, key: p.key(0), bkt: if time { p.buckets[0] } else { 0 } });
        }
    }
    for i in (0..h.len() / 2).rev() {
        sift_down(&mut h, i, &cur_less);
    }
    let ob = c.q.order_by.as_str();
    let limit = if time { 0 } else { c.q.limit.max(0) as usize };
    let top_less = |a: &Candidate, b: &Candidate| worse(ob, &a.r, &a.key, &b.r, &b.key);
    let mut top: Vec<Candidate> = vec![];
    let mut all: Vec<Candidate> = vec![];
    let mut refs: Vec<GroupRef> = vec![];
    let mut chain_buf: Vec<i32> = vec![];
    let want_v = c.metrics & M_VISITORS != 0;
    let order_v = ob == "visitors" && want_v;
    let mut scratch = if order_v { Some(BitCount::new(n_dense)) } else { None };
    while !h.is_empty() {
        let (fkey, fbkt) = (h[0].key, h[0].bkt);
        let mut r = Row::default();
        if time {
            r.bucket = fbkt;
        }
        refs.clear();
        chain_buf.clear();
        while !h.is_empty() && (if time { h[0].bkt == fbkt } else { h[0].key == fkey }) {
            let t0 = &mut h[0];
            let p = &parts[t0.p as usize];
            let i = t0.i as usize;
            r.pageviews += p.pv[i];
            r.events += p.ev[i];
            r.sessions += p.sess[i];
            r.bounces += p.bounce[i];
            r.duration_us += p.dur[i];
            refs.push(GroupRef { p: t0.p, i: t0.i });
            if let Some(coff) = &p.coff {
                chain_buf.extend_from_slice(&p.chains[coff[i] as usize..coff[i + 1] as usize]);
            }
            if i + 1 < p.n {
                t0.i += 1;
                if time {
                    t0.bkt = p.buckets[i + 1];
                } else {
                    t0.key = p.key(i + 1);
                }
                sift_down(&mut h, 0, &cur_less);
            } else {
                heap_pop(&mut h, &cur_less);
            }
        }
        if !chain_buf.is_empty() {
            chain_buf.sort_unstable();
            chain_buf.dedup();
            let st = st.ok_or_else(|| Error::msg("chains without a stitch"))?;
            for &id in &chain_buf {
                let ch = &st.chains[id as usize];
                r.sessions += 1;
                r.duration_us += ch.last - ch.first;
                if ch.pv == 1 {
                    r.bounces += 1;
                }
            }
        }
        if let Some(s) = scratch.as_mut() {
            r.visitors = s.count(parts, &refs)?;
        }
        if limit > 0 && top.len() == limit && !worse(ob, &top[0].r, &top[0].key, &r, fkey) {
            continue; // cannot reach the result: its distinct users are never counted
        }
        let cd = Candidate { r, key: fkey.to_vec(), refs: if want_v && !order_v { refs.clone() } else { vec![] } };
        if limit > 0 {
            top.push(cd);
            let n = top.len() - 1;
            sift_up(&mut top, n, &top_less);
            if top.len() > limit {
                heap_pop(&mut top, &top_less);
            }
        } else {
            all.push(cd);
        }
    }
    if limit > 0 {
        all = top;
    }
    if want_v && !order_v {
        let free: Mutex<Vec<BitCount>> = Mutex::new(vec![]);
        let results: Vec<Mutex<Result<i64>>> = (0..all.len()).map(|_| Mutex::new(Ok(0))).collect();
        crate::parallel_for(all.len(), |i| {
            let cd = &all[i];
            if cd.refs.is_empty() {
                return;
            }
            let mut b = free.lock().pop().unwrap_or_else(|| BitCount::new(n_dense));
            *results[i].lock() = b.count(parts, &cd.refs);
            free.lock().push(b);
        });
        for (cd, r) in all.iter_mut().zip(results) {
            cd.r.visitors = r.into_inner()?;
        }
    }
    let mut rows: Vec<(Row, Vec<u8>)> = all.into_iter().map(|cd| (cd.r, cd.key)).collect();
    if time {
        rows.sort_by_key(|(r, _)| r.bucket);
    } else {
        rows.sort_by(|a, b| {
            if worse(ob, &b.0, &b.1, &a.0, &a.1) {
                std::cmp::Ordering::Less
            } else if worse(ob, &a.0, &a.1, &b.0, &b.1) {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        });
    }
    let mut out: Vec<Row> = rows
        .into_iter()
        .map(|(mut r, k)| {
            r.key = if time { crate::tz::format_minute(r.bucket) } else { String::from_utf8(k).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()) };
            r
        })
        .collect();
    if c.q.group_by.is_empty() && out.is_empty() {
        out.push(Row::default());
    }
    if c.q.limit > 0 && out.len() > c.q.limit as usize {
        out.truncate(c.q.limit as usize);
    }
    Ok(out)
}

/// Stage B: the row loop of scan_view as a const-generic kernel. Every flag the loop tests per row
/// (row selection, grouping mode, visitors, sessions, the time-range check) is a const parameter,
/// so each of the 64 combinations compiles to its own loop without the dead branches; the choice is
/// made once per scan. Same arithmetic, same order of updates as the generic loop.
#[cfg(feature = "kernel")]
pub mod kernel {
    use super::*;

    pub struct Kern<'x, 'g> {
        pub from: i64,
        pub to: i64,
        pub whole: bool,
        pub spans: &'x [ZoneSpan],
        pub single_zone: bool,
        pub zone_off: i64,
        pub unit: i64,
        pub key_min: i64,
        pub want_p: bool,
        pub want_e: bool,
        pub chain_frag: &'x [i32],
        pub chain_id: &'x [i32],
        pub ccur: usize,
        pub frag_f: &'x [FragFilter],
        pub gd: Option<&'x ValueDim>,
        pub gmap: Option<&'g [u32]>,
        pub pv: &'x mut Vec<i64>,
        pub evs: &'x mut Vec<i64>,
        pub sess: &'x mut Vec<i64>,
        pub bounce: &'x mut Vec<i64>,
        pub dur: &'x mut Vec<i64>,
        pub last_frag: &'x mut Vec<i32>,
        pub last_user: &'x mut Vec<i32>,
        pub touched: &'x mut Vec<bool>,
        pub pairs: &'x mut Vec<u64>,
        pub chain_pairs: &'x mut Vec<u64>,
        pub blo: i64,
        pub bhi: i64,
        pub bslot: usize,
    }

    pub type KFn = for<'x, 'g, 'b> fn(&mut Kern<'x, 'g>, &Block<'b>, &[u32]);

    const M_NONE: u8 = 0;
    const M_ROW: u8 = 1;
    const M_FRAG: u8 = 2;
    const M_TIME: u8 = 3;

    pub fn pick(has_f: bool, mode: Mode, v: bool, s: bool, tf: bool) -> KFn {
        macro_rules! m {
            ($hf:literal) => {
                match (mode, v, s, tf) {
                    (Mode::None, false, false, false) => block::<$hf, M_NONE, false, false, false>,
                    (Mode::None, false, false, true) => block::<$hf, M_NONE, false, false, true>,
                    (Mode::None, false, true, false) => block::<$hf, M_NONE, false, true, false>,
                    (Mode::None, false, true, true) => block::<$hf, M_NONE, false, true, true>,
                    (Mode::None, true, false, false) => block::<$hf, M_NONE, true, false, false>,
                    (Mode::None, true, false, true) => block::<$hf, M_NONE, true, false, true>,
                    (Mode::None, true, true, false) => block::<$hf, M_NONE, true, true, false>,
                    (Mode::None, true, true, true) => block::<$hf, M_NONE, true, true, true>,
                    (Mode::Row, false, false, false) => block::<$hf, M_ROW, false, false, false>,
                    (Mode::Row, false, false, true) => block::<$hf, M_ROW, false, false, true>,
                    (Mode::Row, false, true, false) => block::<$hf, M_ROW, false, true, false>,
                    (Mode::Row, false, true, true) => block::<$hf, M_ROW, false, true, true>,
                    (Mode::Row, true, false, false) => block::<$hf, M_ROW, true, false, false>,
                    (Mode::Row, true, false, true) => block::<$hf, M_ROW, true, false, true>,
                    (Mode::Row, true, true, false) => block::<$hf, M_ROW, true, true, false>,
                    (Mode::Row, true, true, true) => block::<$hf, M_ROW, true, true, true>,
                    (Mode::Frag, false, false, false) => block::<$hf, M_FRAG, false, false, false>,
                    (Mode::Frag, false, false, true) => block::<$hf, M_FRAG, false, false, true>,
                    (Mode::Frag, false, true, false) => block::<$hf, M_FRAG, false, true, false>,
                    (Mode::Frag, false, true, true) => block::<$hf, M_FRAG, false, true, true>,
                    (Mode::Frag, true, false, false) => block::<$hf, M_FRAG, true, false, false>,
                    (Mode::Frag, true, false, true) => block::<$hf, M_FRAG, true, false, true>,
                    (Mode::Frag, true, true, false) => block::<$hf, M_FRAG, true, true, false>,
                    (Mode::Frag, true, true, true) => block::<$hf, M_FRAG, true, true, true>,
                    (Mode::Time, false, false, false) => block::<$hf, M_TIME, false, false, false>,
                    (Mode::Time, false, false, true) => block::<$hf, M_TIME, false, false, true>,
                    (Mode::Time, false, true, false) => block::<$hf, M_TIME, false, true, false>,
                    (Mode::Time, false, true, true) => block::<$hf, M_TIME, false, true, true>,
                    (Mode::Time, true, false, false) => block::<$hf, M_TIME, true, false, false>,
                    (Mode::Time, true, false, true) => block::<$hf, M_TIME, true, false, true>,
                    (Mode::Time, true, true, false) => block::<$hf, M_TIME, true, true, false>,
                    (Mode::Time, true, true, true) => block::<$hf, M_TIME, true, true, true>,
                }
            };
        }
        if has_f {
            m!(true)
        } else {
            m!(false)
        }
    }

    fn block<const HF: bool, const M: u8, const V: bool, const S: bool, const TF: bool>(k: &mut Kern, b: &Block, g_codes: &[u32]) {
        let sel = b.sel;
        let mut sel_cur = 0usize;
        let ts = b.ts;
        let typ = b.typ;
        let (from, to) = (k.from, k.to);
        'frags: for f in 0..b.nf {
            let abs = (b.first_frag + f) as i32;
            let mut ch = -1i32;
            let mut ci = -1isize;
            while k.ccur < k.chain_frag.len() && k.chain_frag[k.ccur] < abs {
                k.ccur += 1;
            }
            if k.ccur < k.chain_frag.len() && k.chain_frag[k.ccur] == abs {
                ch = k.chain_id[k.ccur];
                ci = k.ccur as isize;
            }
            if !k.whole && (b.flast[f] < from || b.ffirst[f] >= to) {
                continue;
            }
            for x in k.frag_f {
                let code = if ci >= 0 {
                    x.ovr.as_ref().unwrap()[ci as usize]
                } else if x.exit {
                    b.fexit[f]
                } else {
                    b.fentry[f]
                };
                if !x.allowed[code as usize] {
                    continue 'frags;
                }
            }
            let mut frag_slot = 0usize;
            if M == M_FRAG {
                let g = k.gd.unwrap();
                frag_slot = if ci >= 0 {
                    g.ovr.as_ref().unwrap()[ci as usize] as usize
                } else if g.exit {
                    b.fexit[f] as usize
                } else {
                    b.fentry[f] as usize
                };
            }
            let u = if V { b.fuser[f] as i32 } else { 0 };
            let (mut pa, mut pz) = (b.frows[f] as usize, b.frows[f + 1] as usize);
            if HF {
                while sel_cur < sel.len() && (sel[sel_cur] as usize) < pa {
                    sel_cur += 1;
                }
                let mut e = sel_cur;
                while e < sel.len() && (sel[e] as usize) < pz {
                    e += 1;
                }
                pa = sel_cur;
                pz = e;
                sel_cur = e;
                if pa == pz {
                    continue;
                }
            }
            let fdur = if S { b.flast[f] - b.ffirst[f] } else { 0 };
            let fb = S && b.fpv[f] == 1;
            for pos in pa..pz {
                let r = if HF { sel[pos] as usize } else { pos };
                let mut t = 0i64;
                if TF || M == M_TIME {
                    t = ts[r];
                }
                if TF && (t < from || t >= to) {
                    continue;
                }
                let slot = match M {
                    M_ROW => g_codes[r] as usize,
                    M_TIME => {
                        let mut off = k.zone_off;
                        if !k.single_zone {
                            for sp in k.spans {
                                if t < sp.end {
                                    off = sp.off;
                                    break;
                                }
                            }
                        }
                        let lt = t + off;
                        if cfg!(feature = "bucket") {
                            if lt < k.blo || lt >= k.bhi {
                                k.blo = floor_local(lt, k.unit);
                                k.bhi = k.blo + k.unit;
                                k.bslot = ((k.blo - k.key_min) / k.unit) as usize;
                            }
                            k.bslot
                        } else {
                            ((floor_local(lt, k.unit) - k.key_min) / k.unit) as usize
                        }
                    }
                    M_FRAG => frag_slot,
                    _ => 0,
                };
                if typ[r] != TYPE_PAGEVIEW as u32 {
                    if k.want_e {
                        k.evs[slot] += 1;
                        k.touched[slot] = true;
                    }
                    continue;
                }
                if k.want_p {
                    k.pv[slot] += 1;
                    k.touched[slot] = true;
                }
                if V && k.last_user[slot] != u {
                    k.last_user[slot] = u;
                    let g = match k.gmap {
                        Some(m) => m[u as usize],
                        None => u as u32,
                    };
                    k.pairs.push((slot as u64) << 32 | g as u64);
                    k.touched[slot] = true;
                }
                if S && k.last_frag[slot] != abs {
                    k.last_frag[slot] = abs;
                    k.touched[slot] = true;
                    if ch >= 0 {
                        k.chain_pairs.push((slot as u64) << 32 | ch as u32 as u64);
                    } else {
                        k.sess[slot] += 1;
                        k.dur[slot] += fdur;
                        if fb {
                            k.bounce[slot] += 1;
                        }
                    }
                }
            }
        }
    }
}
