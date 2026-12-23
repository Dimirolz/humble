//! The query engine: one query shape, two paths.
//!  - rollup path: whole days for a group by a dimension (filters only on that dimension), totals with
//!    one eq filter, and totals/time buckets with no filter on any piece of a day that is a prefix or a
//!    suffix on the 15-minute grid (local days of real zones are);
//!  - scan path: arbitrary AND filters over the day's columns, for everything else;
//!  - merge: a day with uncompacted (tail) events is rebuilt in memory, then scanned.
//! Semantics: rows are events with from <= ts < to matching all filters; pageviews/events count
//! matching rows; visitors = distinct visitors with a matching pageview; sessions = distinct sessions
//! with a matching pageview, bounces/duration over those (whole-session values). Visitor ids rotate
//! daily, so per-day partial results add up exactly.
use crate::day::{self, Day, NCOLS};
use crate::event::{self, DAY_US};
use crate::fx;
use crate::json::{self, Doc};
use crate::rollup::{self, Metrics, Rollup, NSLOTS, SLOT_US};
use crate::{Error, Result};
use alloc::vec::Vec;
use hashbrown::HashMap;

pub const M_PAGEVIEWS: i64 = 1;
pub const M_VISITORS: i64 = 2;
pub const M_SESSIONS: i64 = 4;
pub const M_EVENTS: i64 = 8;
pub const M_ALL: i64 = 15;

const HOUR_US: i64 = 3_600_000_000;
const WEEK_US: i64 = 7 * DAY_US;

#[derive(Clone, Copy, Debug)]
pub struct Span {
    pub end: i64,
    pub off: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DimRef {
    Row(usize),
    Entry,
    Exit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    None,
    Dim(DimRef),
    Time(i64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Eq,
    Neq,
    In,
    Contains,
    Prefix,
}

pub struct CFilter<'a> {
    dim: DimRef,
    op: Op,
    values: Vec<&'a [u8]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OrderBy {
    Pageviews,
    Visitors,
    Sessions,
    Events,
}

pub struct Compiled<'a> {
    pub site: &'a [u8],
    pub from: i64,
    pub to: i64,
    spans: Vec<Span>,
    filters: Vec<CFilter<'a>>,
    pub group: Group,
    metrics: i64,
    order: OrderBy,
    limit: usize,
}

impl Compiled<'_> {
    pub fn off_at(&self, ts: i64) -> i64 {
        for s in &self.spans {
            if ts < s.end {
                return s.off;
            }
        }
        self.spans.last().map_or(0, |s| s.off)
    }
    pub fn bucket(&self, ts: i64) -> i64 {
        let unit = if let Group::Time(u) = self.group { u } else { 0 };
        floor_local(ts.wrapping_add(self.off_at(ts)), unit)
    }
    fn uses_ts(&self) -> bool {
        matches!(self.group, Group::Time(_))
    }
}

fn floor_local(local: i64, unit: i64) -> i64 {
    if unit == WEEK_US {
        let mon = -3 * DAY_US; // 1969-12-29 was a Monday
        return (local - mon).div_euclid(WEEK_US) * WEEK_US + mon;
    }
    local.div_euclid(unit) * unit
}

fn parse_dim(name: &[u8]) -> Option<DimRef> {
    match name {
        b"entry_page" => Some(DimRef::Entry),
        b"exit_page" => Some(DimRef::Exit),
        // the raw props string (scan path only: no rollup table, no filter-set block); `prop:<key>` is not built
        _ => event::dim_index(name).map(DimRef::Row),
    }
}

/// Parses one QueryIn object (token i of doc) and compiles it.
pub fn compile<'a>(doc: &'a Doc, i: usize) -> Result<Compiled<'a>> {
    let [site, from, to, tz, spans, filters, group_by, metrics, order_by, limit] =
        doc.fields(i, ["site", "from", "to", "tz", "spans", "filters", "group_by", "metrics", "order_by", "limit"])?;
    let site = doc.str_or(site, b"")?;
    let from = doc.i64_or(from, 0)?;
    let to = doc.i64_or(to, 0)?;
    doc.str_or(tz, b"")?;
    let mut sp = Vec::new();
    if let Some(si) = spans.filter(|&k| !doc.is_null(k)) {
        for e in doc.elems(si)? {
            let [end, off] = doc.fields(e, ["end", "off"])?;
            sp.push(Span { end: doc.req_i64(end)?, off: doc.req_i64(off)? });
        }
    }
    let mut raw_filters = Vec::new();
    if let Some(fi) = filters.filter(|&k| !doc.is_null(k)) {
        for e in doc.elems(fi)? {
            let [dim, op, values] = doc.fields(e, ["dim", "op", "values"])?;
            let (dim, op) = (doc.req_str(dim)?, doc.req_str(op)?);
            let mut vals = Vec::new();
            if let Some(vi) = values {
                for v in doc.elems(vi)? {
                    vals.push(doc.string(v)?);
                }
            }
            raw_filters.push((dim, op, vals));
        }
    }
    let group_by = doc.str_or(group_by, b"")?;
    let metrics = doc.i64_or(metrics, 0)?;
    let order_by = doc.str_or(order_by, b"")?;
    let limit = doc.i64_or(limit, 0)?;
    // compile
    if site.is_empty() || to < from {
        return Err(Error::BadQuery);
    }
    let mut fs = Vec::with_capacity(raw_filters.len());
    for (dim, op, values) in raw_filters {
        let d = parse_dim(dim).ok_or(Error::BadQuery)?;
        let op = match op {
            b"eq" => Op::Eq,
            b"neq" => Op::Neq,
            b"in" => Op::In,
            b"contains" => Op::Contains,
            b"prefix" => Op::Prefix,
            _ => return Err(Error::BadQuery),
        };
        if op != Op::In && values.len() != 1 {
            return Err(Error::BadQuery);
        }
        fs.push(CFilter { dim: d, op, values });
    }
    let group = match group_by {
        b"time:hour" => Group::Time(HOUR_US),
        b"time:day" => Group::Time(DAY_US),
        b"time:week" => Group::Time(WEEK_US),
        b"" => Group::None,
        g => Group::Dim(parse_dim(g).ok_or(Error::BadQuery)?),
    };
    let order = match order_by {
        b"" | b"pageviews" => OrderBy::Pageviews,
        b"visitors" => OrderBy::Visitors,
        b"sessions" => OrderBy::Sessions,
        b"events" => OrderBy::Events,
        _ => return Err(Error::BadQuery),
    };
    Ok(Compiled {
        site,
        from,
        to,
        spans: sp,
        filters: fs,
        group,
        metrics: if metrics == 0 { M_ALL } else { metrics },
        order,
        limit: if limit > 0 { limit as usize } else { 0 },
    })
}

fn find(h: &[u8], n: &[u8]) -> bool {
    n.is_empty() || h.windows(n.len()).any(|w| w == n)
}

fn matches(f: &CFilter, s: &[u8]) -> bool {
    match f.op {
        Op::Eq => s == f.values[0],
        Op::Neq => s != f.values[0],
        Op::In => f.values.iter().any(|v| *v == s),
        Op::Contains => find(s, f.values[0]),
        Op::Prefix => s.starts_with(f.values[0]),
    }
}

// ---------------------------------------------------------------- planning

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Rollup,
    Scan,
    Merge,
    /// answered by the day's filter-set block (fx.rs), computed where the data lives
    Fx,
}

/// What a host has for one day: its segments (all sealed, i.e. disjoint visitor shards with rollups,
/// or not) and whether uncompacted log events of the day exist.
#[derive(Clone, Copy, Debug, Default)]
pub struct DayShape {
    pub day: i64,
    pub tail: bool,
    pub nseg: usize,
    pub sealed: bool,
}

impl DayShape {
    /// Segments that can be read one by one and added up: sealed shards, or a single segment, and no
    /// tail. Anything else (several time-sliced parts, or a tail) needs a merge first.
    pub fn additive(&self) -> bool {
        !self.tail && self.nseg > 0 && (self.sealed || self.nseg == 1)
    }
}

#[derive(Clone, Copy)]
struct Piece {
    lo: i64,
    hi: i64,
    full: bool,
}

fn piece_of(c: &Compiled, day: i64) -> Piece {
    let d0 = day.wrapping_mul(DAY_US);
    let lo = c.from.max(d0);
    let hi = c.to.min(d0.wrapping_add(DAY_US));
    Piece { lo, hi, full: lo == d0 && hi == d0.wrapping_add(DAY_US) }
}

/// A run of slots [s0, s1) that forms one output bucket (bucket ignored for totals).
#[derive(Clone, Copy)]
struct Run {
    s0: usize,
    s1: usize,
    bucket: i64,
}

/// Splits a day piece into prefix/suffix slot runs, or None if the slot tables cannot answer it.
fn slot_runs(c: &Compiled, day: i64, p: Piece) -> Option<Vec<Run>> {
    let d0 = day.wrapping_mul(DAY_US);
    if (p.lo - d0).rem_euclid(SLOT_US) != 0 || (p.hi - d0).rem_euclid(SLOT_US) != 0 {
        return None;
    }
    let s0 = ((p.lo - d0) / SLOT_US) as usize;
    let s1 = ((p.hi - d0) / SLOT_US) as usize;
    let mut runs: Vec<Run> = Vec::new();
    if !c.uses_ts() {
        runs.push(Run { s0, s1, bucket: 0 });
    } else {
        for s in s0..s1 {
            let t0 = d0 + s as i64 * SLOT_US;
            let t1 = t0 + SLOT_US - 1;
            if c.off_at(t0) != c.off_at(t1) {
                return None;
            }
            let b = c.bucket(t0);
            if c.bucket(t1) != b {
                return None;
            }
            match runs.last_mut() {
                Some(r) if r.bucket == b => r.s1 = s + 1,
                _ => {
                    if runs.iter().any(|r| r.bucket == b) {
                        return None; // the bucket comes back (fall-back hour)
                    }
                    runs.push(Run { s0: s, s1: s + 1, bucket: b });
                }
            }
        }
    }
    if runs.iter().any(|r| r.s0 != 0 && r.s1 != NSLOTS) {
        return None;
    }
    Some(runs)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RollupKind {
    None,
    Slots,
    TableAll,
    TableOne,
}

fn rollup_kind(c: &Compiled, day: i64) -> RollupKind {
    let props = DimRef::Row(event::dim::PROPS);
    if c.group == Group::Dim(props) || c.filters.iter().any(|f| f.dim == props) {
        return RollupKind::None; // rollups have no props table (table 17 is entry_page)
    }
    let p = piece_of(c, day);
    match c.group {
        Group::None => {
            if c.filters.is_empty() {
                return if slot_runs(c, day, p).is_some() { RollupKind::Slots } else { RollupKind::None };
            }
            if c.filters.len() == 1 && p.full {
                let f = &c.filters[0];
                if f.op == Op::Eq || (f.op == Op::In && f.values.len() == 1) {
                    return RollupKind::TableOne;
                }
            }
            RollupKind::None
        }
        Group::Time(_) => {
            if c.filters.is_empty() && slot_runs(c, day, p).is_some() {
                RollupKind::Slots
            } else {
                RollupKind::None
            }
        }
        Group::Dim(g) => {
            if !p.full || c.filters.iter().any(|f| f.dim != g) {
                RollupKind::None
            } else {
                RollupKind::TableAll
            }
        }
    }
}

fn table_of(d: DimRef) -> usize {
    match d {
        DimRef::Row(i) => i,
        DimRef::Entry => rollup::T_ENTRY,
        DimRef::Exit => rollup::T_EXIT,
    }
}

/// How a query is answered on a day. With `fx` (the host can get filter-set blocks), a filtered query
/// the block can answer takes it (one small block per day instead of raw columns); an unfiltered one
/// prefers the rollup and takes the block only where the rollup cannot answer (a partial first or last
/// day of a range, grouped by a dimension).
/// Where filter-set blocks may answer: nowhere, additive (sealed or single-segment) days, or every day
/// (open days too: the block is then computed over the merged parts and log tail, src/core/fx.ts).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FxMode {
    Off,
    Sealed,
    All,
    /// All, and blocks also before rollups on additive days (a host that caches blocks, the DO)
    Prefer,
}

pub fn mode_for(c: &Compiled, s: DayShape, use_rollups: bool, fx: FxMode) -> Mode {
    if !s.additive() {
        return if matches!(fx, FxMode::All | FxMode::Prefer) && fx_req(c, s.day).is_some() { Mode::Fx } else { Mode::Merge };
    }
    let fx_ok = fx != FxMode::Off && fx_req(c, s.day).is_some();
    if fx_ok && (!c.filters.is_empty() || fx == FxMode::Prefer) {
        return Mode::Fx;
    }
    if use_rollups && s.sealed && rollup_kind(c, s.day) != RollupKind::None {
        return Mode::Rollup;
    }
    if fx_ok {
        return Mode::Fx;
    }
    Mode::Scan
}

/// Columns a merge needs from every segment of the day: the merge keys, ts and type (sessions are
/// derived again), and the dimensions the query filters or groups by (entry/exit pages: the path).
pub fn merge_cols(c: &Compiled, need: &mut [bool; NCOLS]) {
    for i in crate::merge::REQUIRED {
        need[i] = true;
    }
    let mut dims = |d: DimRef| {
        let i = if let DimRef::Row(i) = d { i } else { event::dim::PATH };
        need[day::dict_col(i)] = true;
        need[day::codes_col(i)] = true;
    };
    for f in &c.filters {
        dims(f.dim);
    }
    if let Group::Dim(g) = c.group {
        dims(g);
    }
}

fn mark(n: &mut [bool; NCOLS], d: DimRef) {
    match d {
        DimRef::Row(i) => {
            n[day::dict_col(i)] = true;
            n[day::codes_col(i)] = true;
        }
        DimRef::Entry | DimRef::Exit => {
            n[day::dict_col(0)] = true;
            n[if d == DimRef::Entry { day::C_SESS_ENTRY } else { day::C_SESS_EXIT }] = true;
        }
    }
}

/// Marks the columns a scan of this day needs.
pub fn scan_cols(c: &Compiled, day: i64, need: &mut [bool; NCOLS]) {
    for i in [day::C_HEADER, day::C_USER_ROWS, day::C_TYP, day::C_USER_SESS, day::C_SESS_ROWS, day::C_SESS_PV, day::C_SESS_DUR] {
        need[i] = true;
    }
    if !piece_of(c, day).full || c.uses_ts() {
        need[day::C_TS] = true;
    }
    for f in &c.filters {
        mark(need, f.dim);
    }
    if let Group::Dim(g) = c.group {
        mark(need, g);
    }
}

// ---------------------------------------------------------------- execution

#[derive(Default)]
pub struct Acc {
    by_key: HashMap<Vec<u8>, Metrics>,
    by_bucket: HashMap<i64, Metrics>,
    pub fx_days: u32,
    pub rollup_days: u32,
    pub scan_days: u32,
    pub merge_days: u32,
    pub scanned_rows: u64,
}

impl Acc {
    fn add_key(&mut self, k: &[u8], m: Metrics) {
        if let Some(x) = self.by_key.get_mut(k) {
            *x += m;
        } else {
            self.by_key.insert(k.to_vec(), m);
        }
    }
    fn add_bucket(&mut self, b: i64, m: Metrics) {
        *self.by_bucket.entry(b).or_default() += m;
    }
    /// Adds what was summed up elsewhere, over other days or other visitors.
    pub fn join(&mut self, o: Acc) {
        for (k, m) in o.by_key {
            *self.by_key.entry(k).or_default() += m;
        }
        for (b, m) in o.by_bucket {
            self.add_bucket(b, m);
        }
        self.fx_days += o.fx_days;
        self.rollup_days += o.rollup_days;
        self.scan_days += o.scan_days;
        self.merge_days += o.merge_days;
        self.scanned_rows += o.scanned_rows;
    }
}

/// Rollup sections a rollup-mode day needs for this query.
pub fn rollup_sections(c: &Compiled, day: i64) -> &'static [u32] {
    // [0, 1+t] per table, as static slices
    static PAIRS: [[u32; 2]; rollup::NTABLES] = {
        let mut p = [[0u32; 2]; rollup::NTABLES];
        let mut t = 0;
        while t < rollup::NTABLES {
            p[t] = [0, 1 + t as u32];
            t += 1;
        }
        p
    };
    match rollup_kind(c, day) {
        RollupKind::None => &[],
        RollupKind::Slots => &[0],
        RollupKind::TableOne => &PAIRS[table_of(c.filters[0].dim)],
        RollupKind::TableAll => {
            let Group::Dim(g) = c.group else { return &[] };
            &PAIRS[table_of(g)]
        }
    }
}

pub fn apply_rollup(c: &Compiled, r: &Rollup, acc: &mut Acc) -> Result<()> {
    for &sec in rollup_sections(c, r.day).get(1..).unwrap_or(&[]) {
        if !r.has[sec as usize - 1] {
            return Err(Error::BadQuery);
        }
    }
    match rollup_kind(c, r.day) {
        RollupKind::None => return Err(Error::BadQuery),
        RollupKind::Slots => {
            let runs = slot_runs(c, r.day, piece_of(c, r.day)).ok_or(Error::BadQuery)?;
            for run in runs {
                let mut m = if run.s0 == 0 { r.pre[run.s1] } else { r.suf[run.s0] };
                for s in run.s0..run.s1 {
                    m.pv += r.pv_slot[s];
                    m.ev += r.ev_slot[s];
                }
                if m.pv + m.ev == 0 {
                    continue;
                }
                if c.uses_ts() {
                    acc.add_bucket(run.bucket, m);
                } else {
                    acc.add_key(b"", m);
                }
            }
        }
        RollupKind::TableOne => {
            let f = &c.filters[0];
            let t = &r.tables[table_of(f.dim)];
            for (k, m) in t.keys.iter().zip(&t.m) {
                if *k == f.values[0] {
                    acc.add_key(b"", *m);
                }
            }
        }
        RollupKind::TableAll => {
            let Group::Dim(g) = c.group else { return Err(Error::BadQuery) };
            let t = &r.tables[table_of(g)];
            for (k, m) in t.keys.iter().zip(&t.m) {
                if c.filters.iter().all(|f| matches(f, k)) {
                    acc.add_key(k, *m);
                }
            }
        }
    }
    Ok(())
}

/// Per-day scratch of a scan, kept across days so a long range allocates once.
#[derive(Default)]
pub struct ScanBuf {
    allowed: Vec<Vec<bool>>,
    m: Vec<Metrics>,
    last_u: Vec<u32>,
    last_s: Vec<u32>,
    bucket_vals: Vec<i64>,
    bucket_idx: HashMap<i64, u32>,
}

pub fn scan_day(c: &Compiled, d: &Day, acc: &mut Acc, sb: &mut ScanBuf) -> Result<()> {
    let p = piece_of(c, d.day);
    let need_ts = !p.full || c.uses_ts();
    if need_ts && !d.has[day::C_TS] {
        return Err(Error::BadQuery);
    }
    let nf = c.filters.len();
    if sb.allowed.len() < nf {
        sb.allowed.resize_with(nf, Vec::new);
    }
    for (f, al) in c.filters.iter().zip(sb.allowed.iter_mut()) {
        let ok = match f.dim {
            DimRef::Row(x) => d.has[day::dict_col(x)] && d.has[day::codes_col(x)],
            DimRef::Entry => d.has[day::dict_col(0)] && d.has[day::C_SESS_ENTRY],
            DimRef::Exit => d.has[day::dict_col(0)] && d.has[day::C_SESS_EXIT],
        };
        if !ok {
            return Err(Error::BadQuery);
        }
        let dict = match f.dim {
            DimRef::Row(i) => &d.dims[i].dict,
            _ => &d.dims[0].dict,
        };
        al.clear();
        al.extend(dict.iter().map(|s| matches(f, s)));
    }
    // group slots: a dictionary code, a bucket index, or 0
    let mut keys: &[&[u8]] = &[b""];
    let ngroups = match c.group {
        Group::None => 1,
        Group::Time(_) => 0,
        Group::Dim(g) => {
            let di = if let DimRef::Row(i) = g { i } else { 0 };
            if !d.has[day::dict_col(di)] {
                return Err(Error::BadQuery);
            }
            keys = &d.dims[di].dict;
            match g {
                DimRef::Row(_) if !d.has[day::codes_col(di)] => return Err(Error::BadQuery),
                DimRef::Entry if !d.has[day::C_SESS_ENTRY] => return Err(Error::BadQuery),
                DimRef::Exit if !d.has[day::C_SESS_EXIT] => return Err(Error::BadQuery),
                _ => {}
            }
            keys.len()
        }
    };
    let ScanBuf { allowed, m, last_u, last_s, bucket_vals, bucket_idx } = sb;
    m.clear();
    m.resize(ngroups, Metrics::default());
    last_u.clear();
    last_u.resize(ngroups, u32::MAX);
    last_s.clear();
    last_s.resize(ngroups, u32::MAX);
    bucket_vals.clear();
    bucket_idx.clear();
    let allowed = &allowed[..nf];
    let mut scanned: u64 = 0;
    for u in 0..d.nusers as usize {
        'sess: for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
            for (f, al) in c.filters.iter().zip(allowed) {
                match f.dim {
                    DimRef::Entry if !al[d.sess_entry[s] as usize] => continue 'sess,
                    DimRef::Exit if !al[d.sess_exit[s] as usize] => continue 'sess,
                    _ => {}
                }
            }
            'row: for r in d.sess_start[s] as usize..d.sess_start[s + 1] as usize {
                scanned += 1;
                if need_ts && (d.ts[r] < p.lo || d.ts[r] >= p.hi) {
                    continue;
                }
                for (f, al) in c.filters.iter().zip(allowed) {
                    if let DimRef::Row(x) = f.dim {
                        if !al[d.code(x, r, u) as usize] {
                            continue 'row;
                        }
                    }
                }
                let g = match c.group {
                    Group::None => 0,
                    Group::Dim(DimRef::Row(x)) => d.code(x, r, u) as usize,
                    Group::Dim(DimRef::Entry) => d.sess_entry[s] as usize,
                    Group::Dim(DimRef::Exit) => d.sess_exit[s] as usize,
                    Group::Time(_) => {
                        let b = c.bucket(d.ts[r]);
                        *bucket_idx.entry(b).or_insert_with(|| {
                            bucket_vals.push(b);
                            m.push(Metrics::default());
                            last_u.push(u32::MAX);
                            last_s.push(u32::MAX);
                            (bucket_vals.len() - 1) as u32
                        }) as usize
                    }
                };
                let x = &mut m[g];
                if d.typ[r] == event::TYPE_PAGEVIEW {
                    x.pv += 1;
                    if last_u[g] != u as u32 {
                        last_u[g] = u as u32;
                        x.vis += 1;
                    }
                    if last_s[g] != s as u32 {
                        last_s[g] = s as u32;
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
    acc.scanned_rows += scanned;
    if c.uses_ts() {
        for (b, x) in bucket_vals.iter().zip(m.iter()) {
            if x.pv + x.ev > 0 {
                acc.add_bucket(*b, *x);
            }
        }
    } else {
        for (i, x) in m.iter().enumerate() {
            if x.pv + x.ev > 0 {
                acc.add_key(keys[i], *x);
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- FX: filter-set blocks

/// The split slot a query needs from a day's block: any, or pieces cut at slot k (1..95).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KReq {
    Any,
    At(u32),
}

#[derive(Clone, Copy)]
enum Sel {
    Whole,
    P0,
    P1,
}

/// The FX index of a dimension (None for dimensions the blocks do not list).
pub fn fx_dim(d: DimRef) -> Option<usize> {
    match d {
        DimRef::Entry => fx::fx_index(rollup::T_ENTRY),
        DimRef::Exit => fx::fx_index(rollup::T_EXIT),
        DimRef::Row(i) if i != event::dim::PROPS => fx::fx_index(i),
        _ => None,
    }
}

fn piece_sel(day: i64, lo: i64, hi: i64) -> Option<(Sel, KReq)> {
    let d0 = day.wrapping_mul(DAY_US);
    let d1 = d0.wrapping_add(DAY_US);
    if lo == d0 && hi == d1 {
        return Some((Sel::Whole, KReq::Any));
    }
    if lo == d0 && hi > d0 && hi < d1 && (hi - d0) % SLOT_US == 0 {
        return Some((Sel::P0, KReq::At(((hi - d0) / SLOT_US) as u32)));
    }
    if hi == d1 && lo > d0 && lo < d1 && (lo - d0) % SLOT_US == 0 {
        return Some((Sel::P1, KReq::At(((lo - d0) / SLOT_US) as u32)));
    }
    None
}

fn run_sel(r: &Run) -> (Sel, KReq) {
    match (r.s0, r.s1) {
        (0, NSLOTS) => (Sel::Whole, KReq::Any),
        (0, s1) => (Sel::P0, KReq::At(s1 as u32)),
        (s0, _) => (Sel::P1, KReq::At(s0 as u32)),
    }
}

fn join_k(a: KReq, b: KReq) -> Option<KReq> {
    match (a, b) {
        (x, KReq::Any) | (KReq::Any, x) => Some(x),
        (KReq::At(x), KReq::At(y)) if x == y => Some(a),
        _ => None,
    }
}

/// Whether a filter-set block of this day can answer the query, and at which split.
pub fn fx_req(c: &Compiled, day: i64) -> Option<KReq> {
    if let Group::Dim(g) = c.group {
        fx_dim(g)?;
    }
    let p = piece_of(c, day);
    match c.group {
        Group::Time(_) => slot_runs(c, day, p)?.iter().try_fold(KReq::Any, |k, r| join_k(k, run_sel(r).1)),
        _ => piece_sel(day, p.lo, p.hi).map(|x| x.1),
    }
}

/// The canonical JSON of a query's filter set (sorted), the identity of its blocks.
pub fn filters_json(c: &Compiled, out: &mut Vec<u8>) {
    let mut fs: Vec<Vec<u8>> = c
        .filters
        .iter()
        .map(|f| {
            let mut b = Vec::new();
            b.extend_from_slice(b"{\"dim\":");
            let name: &[u8] = match f.dim {
                DimRef::Row(i) => event::DIM_NAMES[i].as_bytes(),
                DimRef::Entry => b"entry_page",
                DimRef::Exit => b"exit_page",
            };
            json::write_str(&mut b, name);
            b.extend_from_slice(b",\"op\":");
            json::write_str(&mut b, match f.op {
                Op::Eq => b"eq",
                Op::Neq => b"neq",
                Op::In => b"in",
                Op::Contains => b"contains",
                Op::Prefix => b"prefix",
            });
            b.extend_from_slice(b",\"values\":[");
            for (i, v) in f.values.iter().enumerate() {
                if i > 0 {
                    b.push(b',');
                }
                json::write_str(&mut b, v);
            }
            b.extend_from_slice(b"]}");
            b
        })
        .collect();
    fs.sort();
    out.push(b'[');
    for (i, f) in fs.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend_from_slice(f);
    }
    out.push(b']');
}

/// Columns a filter-set block needs from every segment of the day.
pub fn fx_cols(c: &Compiled, need: &mut [bool; NCOLS]) {
    for i in [day::C_HEADER, day::C_USER_ROWS, day::C_TYP, day::C_TS, day::C_USER_SESS, day::C_SESS_ROWS, day::C_SESS_PV, day::C_SESS_DUR] {
        need[i] = true;
    }
    mark(need, DimRef::Entry);
    mark(need, DimRef::Exit);
    for &t in fx::FXT.iter() {
        if t != rollup::T_ENTRY && t != rollup::T_EXIT {
            mark(need, DimRef::Row(t));
        }
    }
    for f in &c.filters {
        mark(need, f.dim);
    }
}

/// Columns an open day's block needs from every part: the merge keys and the block's dimensions (the
/// merge derives sessions again).
pub fn fx_open_cols(c: &Compiled, need: &mut [bool; NCOLS]) {
    for i in crate::merge::REQUIRED {
        need[i] = true;
    }
    mark(need, DimRef::Entry);
    for &t in fx::FXT.iter() {
        if t != rollup::T_ENTRY && t != rollup::T_EXIT {
            mark(need, DimRef::Row(t));
        }
    }
    for f in &c.filters {
        mark(need, f.dim);
    }
}

#[derive(Clone, Copy)]
struct FxAcc {
    pm: fx::PM,
    lu: [u32; 3],
    ls: [u32; 3],
}

#[inline]
fn fx_bump(a: &mut FxAcc, piece: usize, pv: bool, u: u32, s: u32, bounce: bool, dur: i64) {
    for (m, slot) in [(0usize, 0usize), (1 + piece, 1 + piece)] {
        let x = if m == 0 { &mut a.pm.w } else { &mut a.pm.p[piece] };
        if pv {
            x.pv += 1;
            if a.lu[slot] != u {
                a.lu[slot] = u;
                x.vis += 1;
            }
            if a.ls[slot] != s {
                a.ls[slot] = s;
                x.ses += 1;
                x.bnc += bounce as i64;
                x.dur += dur;
            }
        } else {
            x.ev += 1;
        }
    }
}

/// The filter-set block of one day: the query's filters over the day's visitor-disjoint slices (every
/// sealed shard, or the one segment), with every metric for the whole day and for the pieces [0, k) and
/// [k, 96) (slots). Counting is the scan's: rows matching all filters, visitors and sessions with a
/// matching pageview, bounces and duration of whole sessions.
pub fn fx_block<'a>(c: &Compiled, ds: &[Day<'a>], k: u32) -> Result<fx::Block<'a>> {
    if k as usize >= NSLOTS {
        return Err(Error::BadQuery);
    }
    let init = FxAcc { pm: fx::PM::default(), lu: [u32::MAX; 3], ls: [u32::MAX; 3] };
    let mut own = init;
    let mut ents: Vec<(u8, &'a [u8], FxAcc)> = Vec::new();
    let mut at: HashMap<(u8, &'a [u8]), u32> = HashMap::new();
    let mut allowed: Vec<Vec<bool>> = Vec::with_capacity(c.filters.len());
    let (mut ub, mut sb) = (0u32, 0u32);
    for d in ds {
        let mut need = [false; NCOLS];
        fx_cols(c, &mut need);
        if need.iter().zip(&d.has).any(|(&n, &h)| n && !h) {
            return Err(Error::BadQuery);
        }
        allowed.clear();
        for f in &c.filters {
            let dict = match f.dim {
                DimRef::Row(i) => &d.dims[i].dict,
                _ => &d.dims[event::dim::PATH].dict,
            };
            allowed.push(dict.iter().map(|s| matches(f, s)).collect());
        }
        let dicts: [&[&'a [u8]]; fx::NFX] = core::array::from_fn(|j| {
            let t = fx::FXT[j];
            if t == rollup::T_ENTRY || t == rollup::T_EXIT {
                &d.dims[event::dim::PATH].dict[..]
            } else {
                &d.dims[t].dict[..]
            }
        });
        let mut cache: [Vec<u32>; fx::NFX] = core::array::from_fn(|j| alloc::vec![u32::MAX; dicts[j].len()]);
        let day0 = d.day.wrapping_mul(DAY_US);
        for u in 0..d.nusers as usize {
            'sess: for s in d.user_sess[u] as usize..d.user_sess[u + 1] as usize {
                for (f, al) in c.filters.iter().zip(&allowed) {
                    match f.dim {
                        DimRef::Entry if !al[d.sess_entry[s] as usize] => continue 'sess,
                        DimRef::Exit if !al[d.sess_exit[s] as usize] => continue 'sess,
                        _ => {}
                    }
                }
                let bounce = d.sess_pv[s] == 1;
                let dur = d.sess_dur[s];
                let (uu, ss) = (ub + u as u32, sb + s as u32);
                'row: for r in d.sess_start[s] as usize..d.sess_start[s + 1] as usize {
                    for (f, al) in c.filters.iter().zip(&allowed) {
                        if let DimRef::Row(x) = f.dim {
                            if !al[d.code(x, r, u) as usize] {
                                continue 'row;
                            }
                        }
                    }
                    let piece = ((d.ts[r] - day0) / SLOT_US >= k as i64) as usize;
                    let pv = d.typ[r] == event::TYPE_PAGEVIEW;
                    fx_bump(&mut own, piece, pv, uu, ss, bounce, dur);
                    for j in 0..fx::NFX {
                        let code = match fx::FXT[j] {
                            rollup::T_ENTRY => d.sess_entry[s],
                            rollup::T_EXIT => d.sess_exit[s],
                            t => d.code(t, r, u),
                        } as usize;
                        let mut i = cache[j][code];
                        if i == u32::MAX {
                            let key = dicts[j][code];
                            let n = ents.len() as u32;
                            i = *at.entry((j as u8, key)).or_insert(n);
                            if i == n {
                                ents.push((j as u8, key, init));
                            }
                            cache[j][code] = i;
                        }
                        fx_bump(&mut ents[i as usize].2, piece, pv, uu, ss, bounce, dur);
                    }
                }
            }
        }
        ub = ub.checked_add(d.nusers).ok_or(Error::BadQuery)?;
        sb = sb.checked_add(d.nsess).ok_or(Error::BadQuery)?;
    }
    let mut blk = fx::Block { own: own.pm, ..Default::default() };
    for (j, key, a) in ents {
        blk.lists[j as usize].push((key, a.pm));
    }
    for l in blk.lists.iter_mut() {
        l.sort_unstable_by(|x, y| x.0.cmp(y.0));
    }
    Ok(blk)
}

/// Adds a day's filter-set block (split at k) to a query's result.
pub fn apply_fx(c: &Compiled, day: i64, k: u32, blk: &fx::Block, acc: &mut Acc) -> Result<()> {
    let pick = |pm: &fx::PM, s: Sel| match s {
        Sel::Whole => pm.w,
        Sel::P0 => pm.p[0],
        Sel::P1 => pm.p[1],
    };
    let check = |r: KReq| if r == KReq::Any || r == KReq::At(k) { Ok(()) } else { Err(Error::BadQuery) };
    let p = piece_of(c, day);
    match c.group {
        Group::Time(_) => {
            for run in slot_runs(c, day, p).ok_or(Error::BadQuery)? {
                let (sel, r) = run_sel(&run);
                check(r)?;
                let m = pick(&blk.own, sel);
                if m.pv + m.ev > 0 {
                    acc.add_bucket(run.bucket, m);
                }
            }
        }
        Group::None => {
            let (sel, r) = piece_sel(day, p.lo, p.hi).ok_or(Error::BadQuery)?;
            check(r)?;
            let m = pick(&blk.own, sel);
            if m.pv + m.ev > 0 {
                acc.add_key(b"", m);
            }
        }
        Group::Dim(g) => {
            let (sel, r) = piece_sel(day, p.lo, p.hi).ok_or(Error::BadQuery)?;
            check(r)?;
            let j = fx_dim(g).ok_or(Error::BadQuery)?;
            for (key, pm) in &blk.lists[j] {
                let m = pick(pm, sel);
                if m.pv + m.ev > 0 {
                    acc.add_key(key, m);
                }
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- results

pub struct Row {
    key: Vec<u8>,
    bucket: i64,
    m: Metrics,
}

fn metric_of(o: OrderBy, x: &Metrics) -> i64 {
    match o {
        OrderBy::Pageviews => x.pv,
        OrderBy::Visitors => x.vis,
        OrderBy::Sessions => x.ses,
        OrderBy::Events => x.ev,
    }
}

fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe.div_euclid(1460) + doe.div_euclid(36524) - doe.div_euclid(146096)).div_euclid(365);
    let doy = doe - (365 * yoe + yoe.div_euclid(4) - yoe.div_euclid(100));
    let mp = (5 * doy + 2).div_euclid(153);
    let d = (doy - (153 * mp + 2).div_euclid(5) + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (yoe + era * 400 + (m <= 2) as i64, m, d)
}

fn pad(out: &mut Vec<u8>, v: u64, w: usize) {
    let mut t = Vec::new();
    json::write_uint(&mut t, v);
    for _ in t.len()..w {
        out.push(b'0');
    }
    out.extend_from_slice(&t);
}

fn mask(metrics: i64, m: &mut Metrics) {
    if metrics & M_PAGEVIEWS == 0 {
        m.pv = 0;
    }
    if metrics & M_VISITORS == 0 {
        m.vis = 0;
    }
    if metrics & M_SESSIONS == 0 {
        m.ses = 0;
        m.bnc = 0;
        m.dur = 0;
    }
    if metrics & M_EVENTS == 0 {
        m.ev = 0;
    }
}

/// "YYYY-MM-DDTHH:MM" of a local bucket start.
pub fn bucket_key(b: i64) -> Vec<u8> {
    let days = b.div_euclid(DAY_US);
    let rem = b - days * DAY_US;
    let (y, m, d) = civil(days);
    let mins = rem.div_euclid(60_000_000);
    let mut o = Vec::with_capacity(16);
    pad(&mut o, y as u64, 4);
    o.push(b'-');
    pad(&mut o, m as u64, 2);
    o.push(b'-');
    pad(&mut o, d as u64, 2);
    o.push(b'T');
    pad(&mut o, mins.div_euclid(60) as u64, 2);
    o.push(b':');
    pad(&mut o, mins.rem_euclid(60) as u64, 2);
    o
}

pub fn finish(c: &Compiled, mut acc: Acc) -> Vec<Row> {
    // Unselected metrics are zeroed before ordering, and a group with nothing left is dropped.
    for m in acc.by_bucket.values_mut().chain(acc.by_key.values_mut()) {
        mask(c.metrics, m);
    }
    acc.by_bucket.retain(|_, m| *m != Metrics::default());
    acc.by_key.retain(|_, m| *m != Metrics::default());
    let mut rows: Vec<Row> = Vec::new();
    if c.uses_ts() {
        rows.extend(acc.by_bucket.into_iter().map(|(b, m)| Row { key: bucket_key(b), bucket: b, m }));
        rows.sort_unstable_by_key(|r| r.bucket);
    } else {
        rows.extend(acc.by_key.into_iter().map(|(key, m)| Row { key, bucket: 0, m }));
        let o = c.order;
        rows.sort_unstable_by(|x, y| metric_of(o, &y.m).cmp(&metric_of(o, &x.m)).then_with(|| x.key.cmp(&y.key)));
    }
    if c.group == Group::None && rows.is_empty() {
        rows.push(Row { key: Vec::new(), bucket: 0, m: Metrics::default() });
    }
    if c.limit > 0 && rows.len() > c.limit {
        rows.truncate(c.limit);
    }
    rows
}

pub fn write_rows(b: &mut Vec<u8>, rows: &[Row]) {
    b.push(b'[');
    for (i, r) in rows.iter().enumerate() {
        if i > 0 {
            b.push(b',');
        }
        b.extend_from_slice(b"{\"key\":");
        json::write_str(b, &r.key);
        for (name, v) in [
            (&b",\"bucket\":"[..], r.bucket),
            (b",\"pageviews\":", r.m.pv),
            (b",\"visitors\":", r.m.vis),
            (b",\"sessions\":", r.m.ses),
            (b",\"bounces\":", r.m.bnc),
            (b",\"duration_us\":", r.m.dur),
            (b",\"events\":", r.m.ev),
        ] {
            b.extend_from_slice(name);
            json::write_int(b, v);
        }
        b.push(b'}');
    }
    b.push(b']');
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys() {
        assert_eq!(bucket_key(0), b"1970-01-01T00:00");
        assert_eq!(bucket_key(1741000000000000 / 3_600_000_000 * 3_600_000_000), b"2025-03-03T11:00");
        assert_eq!(floor_local(0, WEEK_US), -3 * DAY_US);
    }

    /// A span's end is exclusive: the instant of a DST change already has the new offset.
    #[test]
    fn span_end_exclusive() {
        let src = br#"{"site":"s","from":0,"to":100,"group_by":"time:hour","spans":[{"end":50,"off":3600000000},{"end":100,"off":7200000000}]}"#;
        let doc = crate::json::parse(src).unwrap();
        let c = compile(&doc, 0).unwrap();
        assert_eq!(c.off_at(49), 3_600_000_000);
        assert_eq!(c.off_at(50), 7_200_000_000);
        assert_eq!(c.off_at(100), 7_200_000_000);
    }
}
