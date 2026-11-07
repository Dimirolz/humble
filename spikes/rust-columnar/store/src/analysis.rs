//! Funnels, retention and the raw event scan (Go: analysis.go).

use crate::error::{Error, Result};
use crate::event::*;
use crate::index::stable_sources;
use crate::query::*;
use crate::scan::{compile_filters, FragFilter, RowFilter, ViewPlan};
use crate::stitch::Stitch;
use crate::store::Store;
use crate::tz::zone_spans;
use crate::view::{Block, NeedSet, View};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FunnelStep {
    #[serde(rename = "type", default, skip_serializing_if = "String::is_empty")]
    pub typ: String,
    #[serde(default, deserialize_with = "null_vec")]
    pub filters: Vec<Filter>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FunnelQuery {
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub from: i64,
    #[serde(default)]
    pub to: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "null_vec")]
    pub filters: Vec<Filter>,
    #[serde(default, deserialize_with = "null_vec")]
    pub steps: Vec<FunnelStep>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RetentionQuery {
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub from: i64,
    #[serde(default)]
    pub to: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tz: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "null_vec")]
    pub filters: Vec<Filter>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RetentionCell {
    #[serde(rename = "Cohort")]
    pub cohort: i64,
    #[serde(rename = "Offset")]
    pub offset: i64,
    #[serde(rename = "Users")]
    pub users: i64,
}

/// For each stitched fragment of a view, the stage it leaves a session in for every entry stage.
#[derive(Default)]
struct FunnelTrans {
    chain: Vec<i32>,
    next: Vec<u8>,
}

struct StepC {
    typ: i32,
    row_f: Vec<RowFilter>,
    frag_f: Vec<FragFilter>,
    none: bool,
}

/// Per block: the code column of each row filter, remapped for prop filters.
#[derive(Default)]
struct BlockFilters {
    remapped: Vec<Option<Vec<u32>>>,
}

impl BlockFilters {
    fn load(&mut self, b: &Block, row_f: &[RowFilter]) {
        self.remapped.clear();
        for x in row_f {
            self.remapped.push(x.remap.as_ref().map(|m| b.dims[x.dim].iter().map(|&c| m[c as usize]).collect()));
        }
    }
    #[inline]
    fn pass(&self, b: &Block, row_f: &[RowFilter], r: usize) -> bool {
        for (i, x) in row_f.iter().enumerate() {
            let c = match &self.remapped[i] {
                Some(v) => v[r],
                None => b.dims[x.dim][r],
            };
            if !x.allowed[c as usize] {
                return false;
            }
        }
        true
    }
}

fn frag_passes(frag_f: &[FragFilter], b: &Block, f: usize, ci: isize) -> bool {
    for x in frag_f {
        let code = if ci >= 0 {
            x.ovr.as_ref().unwrap()[ci as usize]
        } else if x.exit {
            b.fexit[f]
        } else {
            b.fentry[f]
        };
        if !x.allowed[code as usize] {
            return false;
        }
    }
    true
}

fn funnel_view(q: &FunnelQuery, v: &View, st: &Stitch) -> Result<(Vec<i64>, FunnelTrans)> {
    let mut tr = FunnelTrans::default();
    let vp = ViewPlan { v, st: Some(st), chain: st.chain_of.get(&v.id()) };
    let (base, base_f, none) = compile_filters(&vp, &q.filters)?;
    let mut counts = vec![0i64; q.steps.len()];
    if none {
        return Ok((counts, tr));
    }
    let day_start = v.day() * DAY_US;
    let whole = q.from <= day_start && q.to >= day_start + DAY_US;
    let mut need = NeedSet { typ: true, ts: !whole, first_last: true, ..Default::default() };
    filter_needs(&mut need, &base, &base_f);
    let mut steps = Vec::with_capacity(q.steps.len());
    for s in &q.steps {
        let typ = match s.typ.as_str() {
            "pageview" => TYPE_PAGEVIEW as i32,
            "custom" => TYPE_CUSTOM as i32,
            _ => -1,
        };
        let (row_f, frag_f, none) = compile_filters(&vp, &s.filters)?;
        filter_needs(&mut need, &row_f, &frag_f);
        steps.push(StepC { typ, row_f, frag_f, none });
    }
    let (chain_frag, chain_id): (&[i32], &[i32]) = match vp.chain {
        Some(c) => (&c.frag, &c.chain),
        None => (&[], &[]),
    };
    let mut ccur = 0;
    let mut bf_base = BlockFilters::default();
    let mut bf_steps: Vec<BlockFilters> = (0..steps.len()).map(|_| BlockFilters::default()).collect();
    let ns = steps.len();
    v.blocks(&need, &mut |b: &Block| -> Result<()> {
        bf_base.load(b, &base);
        for (i, s) in steps.iter().enumerate() {
            if !s.none {
                bf_steps[i].load(b, &s.row_f);
            }
        }
        let run = |f: usize, ci: isize, mut stage: usize| -> usize {
            if stage >= ns || b.flast[f] < q.from || b.ffirst[f] >= q.to || !frag_passes(&base_f, b, f, ci) {
                return stage;
            }
            for r in b.frows[f] as usize..b.frows[f + 1] as usize {
                if !whole {
                    let ts = b.ts[r];
                    if ts < q.from || ts >= q.to {
                        continue;
                    }
                }
                if !bf_base.pass(b, &base, r) {
                    continue;
                }
                let c = &steps[stage];
                if c.none || (c.typ >= 0 && b.typ[r] as i32 != c.typ) || !frag_passes(&c.frag_f, b, f, ci) {
                    continue;
                }
                if !bf_steps[stage].pass(b, &c.row_f, r) {
                    continue;
                }
                stage += 1;
                if stage == ns {
                    return stage;
                }
            }
            stage
        };
        for f in 0..b.nf {
            let abs = (b.first_frag + f) as i32;
            while ccur < chain_frag.len() && chain_frag[ccur] < abs {
                ccur += 1;
            }
            if ccur < chain_frag.len() && chain_frag[ccur] == abs {
                tr.chain.push(chain_id[ccur]);
                for inn in 0..=ns {
                    tr.next.push(run(f, ccur as isize, inn) as u8);
                }
                continue;
            }
            let stage = run(f, -1, 0);
            for c in counts.iter_mut().take(stage) {
                *c += 1;
            }
        }
        Ok(())
    })?;
    Ok((counts, tr))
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

fn collect<T: Send>(n: usize, f: impl Fn(usize) -> Result<T> + Sync) -> Result<Vec<T>> {
    let slots: Vec<Mutex<Option<Result<T>>>> = (0..n).map(|_| Mutex::new(None)).collect();
    crate::parallel_for(n, |i| *slots[i].lock() = Some(f(i)));
    let mut out = Vec::with_capacity(n);
    let mut errs = vec![];
    for s in slots {
        match s.into_inner().unwrap() {
            Ok(x) => out.push(x),
            Err(e) => errs.push(e),
        }
    }
    if !errs.is_empty() {
        return Err(join_errs(errs));
    }
    Ok(out)
}

/// errors.Join: the messages separated by newlines; the first error's kind.
pub fn join_errs(errs: Vec<Error>) -> Error {
    if errs.len() == 1 {
        return errs.into_iter().next().unwrap();
    }
    let msg = errs.iter().map(|e| e.to_string()).collect::<Vec<_>>().join("\n");
    match &errs[0] {
        Error::Corrupt(_) => Error::Corrupt(msg),
        Error::PartCorrupt(_) => Error::PartCorrupt(msg),
        _ => Error::Msg(msg),
    }
}

pub fn par_map<T: Send>(n: usize, f: impl Fn(usize) -> Result<T> + Sync) -> Result<Vec<T>> {
    collect(n, f)
}

impl Store {
    /// The number of sessions reaching each step.
    pub fn funnel(&self, q: &FunnelQuery) -> Result<Vec<i64>> {
        if q.steps.is_empty() || q.steps.len() > 32 {
            return Err(Error::msg("a funnel needs 1 to 32 steps"));
        }
        for f in &q.filters {
            if !valid_dim(&f.dim) {
                return Err(Error::msg(format!("unknown dimension {:?}", f.dim)));
            }
        }
        for s in &q.steps {
            if !s.typ.is_empty() && s.typ != "pageview" && s.typ != "custom" {
                return Err(Error::msg(format!("unknown step type {:?}", s.typ)));
            }
            for f in &s.filters {
                if !valid_dim(&f.dim) {
                    return Err(Error::msg(format!("unknown dimension {:?}", f.dim)));
                }
            }
        }
        let (_sn, views) = self.snapshot_read(&q.site)?;
        let st = self.stitch_for(&q.site, &views)?;
        let work = views_in_range(&views, q.from, q.to);
        let res = collect(work.len(), |i| funnel_view(q, &work[i], &st))?;
        let mut total = vec![0i64; q.steps.len()];
        for (c, _) in &res {
            for (k, x) in c.iter().enumerate() {
                total[k] += x;
            }
        }
        // Sessions crossing midnight: compose each fragment's stage transition in day order.
        let mut stages: HashMap<i32, usize> = HashMap::new();
        let w = q.steps.len() + 1;
        for (_, t) in &res {
            for (k, &id) in t.chain.iter().enumerate() {
                let cur = *stages.get(&id).unwrap_or(&0);
                stages.insert(id, t.next[k * w + cur] as usize);
            }
        }
        for (_, stage) in stages {
            for t in total.iter_mut().take(stage) {
                *t += 1;
            }
        }
        Ok(total)
    }

    /// Weekly cohorts on the stable id, ordered by cohort, offset.
    pub fn retention(&self, q: &RetentionQuery) -> Result<Vec<RetentionCell>> {
        let c = compile(Query { site: q.site.clone(), from: q.from, to: q.to, tz: q.tz.clone(), filters: q.filters.clone(), metrics: M_PAGEVIEWS, ..Default::default() })?;
        let (_sn, views) = self.snapshot_read(&q.site)?;
        let st = if c.sessions { Some(self.stitch_for(&q.site, &views)?) } else { None };
        let work = views_in_range(&views, q.from, q.to);
        let first_week = floor_local(q.from + zone_spans(&c.loc, q.from, q.from + 1)[0].off, WEEK_US);
        let idx = self.cached_index(true, &q.site, &views, |v| stable_sources(v))?;
        let weeks: Mutex<Vec<[u64; 2]>> = Mutex::new(vec![[0, 0]; idx.n]);
        let empty: Vec<u32> = vec![];
        collect(work.len(), |i| {
            let gmap = idx.maps.get(&work[i].id()).unwrap_or(&empty);
            retention_view(q, &c, &work[i], st.as_deref(), first_week, gmap, &weeks)
        })?;
        let mut cells: HashMap<(i64, i64), i64> = HashMap::new();
        for b in weeks.into_inner() {
            if b == [0, 0] {
                continue;
            }
            let mut first = -1i64;
            for w in 0..128i64 {
                if b[(w / 64) as usize] & (1 << (w % 64)) != 0 {
                    if first < 0 {
                        first = w;
                    }
                    *cells.entry((first, w - first)).or_default() += 1;
                }
            }
        }
        let mut out: Vec<RetentionCell> = cells.into_iter().map(|((k, off), n)| RetentionCell { cohort: first_week + k * WEEK_US, offset: off, users: n }).collect();
        out.sort_by_key(|c| (c.cohort, c.offset));
        Ok(out)
    }

    /// Calls f for every live event of a site or all sites (""), parts and tail; order unspecified.
    pub fn scan(&self, site: &str, f: &mut dyn FnMut(Event) -> Result<()>) -> Result<()> {
        for st in self.sites() {
            if !site.is_empty() && st != site {
                continue;
            }
            let (_sn, views) = self.snapshot_read(&st)?;
            for v in &views {
                scan_view_events(&st, v, f)?;
            }
        }
        Ok(())
    }
}

fn retention_view(q: &RetentionQuery, c: &Compiled, v: &View, st: Option<&Stitch>, first_week: i64, gmap: &[u32], weeks: &Mutex<Vec<[u64; 2]>>) -> Result<()> {
    let vp = ViewPlan { v, st, chain: st.and_then(|s| s.chain_of.get(&v.id())) };
    let (row_f, frag_f, none) = compile_filters(&vp, &q.filters)?;
    if none || gmap.len() <= 1 {
        return Ok(());
    }
    let mut need = NeedSet { typ: true, ts: true, stable: true, ..Default::default() };
    filter_needs(&mut need, &row_f, &frag_f);
    let mut seen = vec![[0u64; 2]; gmap.len()];
    let spans = zone_spans(&c.loc, v.day() * DAY_US, (v.day() + 1) * DAY_US);
    let chain_frag: &[i32] = vp.chain.map(|c| &c.frag[..]).unwrap_or(&[]);
    let mut ccur = 0;
    let mut bf = BlockFilters::default();
    v.blocks(&need, &mut |b: &Block| -> Result<()> {
        bf.load(b, &row_f);
        for f in 0..b.nf {
            let mut ci = -1isize;
            let abs = (b.first_frag + f) as i32;
            while ccur < chain_frag.len() && chain_frag[ccur] < abs {
                ccur += 1;
            }
            if ccur < chain_frag.len() && chain_frag[ccur] == abs {
                ci = ccur as isize;
            }
            if !frag_passes(&frag_f, b, f, ci) {
                continue;
            }
            for r in b.frows[f] as usize..b.frows[f + 1] as usize {
                if b.typ[r] != TYPE_PAGEVIEW as u32 || b.stable[r] == 0 || b.ts[r] < q.from || b.ts[r] >= q.to {
                    continue;
                }
                if !bf.pass(b, &row_f, r) {
                    continue;
                }
                let mut off = 0;
                for sp in &spans {
                    if b.ts[r] < sp.end {
                        off = sp.off;
                        break;
                    }
                }
                let w = (floor_local(b.ts[r] + off, WEEK_US) - first_week) / WEEK_US;
                if !(0..128).contains(&w) {
                    return Err(Error::msg("retention range is limited to 128 weeks"));
                }
                seen[b.stable[r] as usize][(w / 64) as usize] |= 1 << (w % 64);
            }
        }
        Ok(())
    })?;
    let mut wk = weeks.lock();
    for (code, x) in seen.iter().enumerate() {
        if *x != [0, 0] {
            let g = gmap[code] as usize;
            wk[g][0] |= x[0];
            wk[g][1] |= x[1];
        }
    }
    Ok(())
}

pub fn scan_view_events(site: &str, v: &View, f: &mut dyn FnMut(Event) -> Result<()>) -> Result<()> {
    let ts = v.ts()?;
    let typ = v.typ()?;
    let ft = v.frags()?;
    let (sc, sd) = v.stable()?;
    let mut codes = Vec::with_capacity(NUM_DIMS);
    let mut dicts = Vec::with_capacity(NUM_DIMS);
    for i in 0..NUM_DIMS {
        let (c, d) = v.dim(i)?;
        codes.push(c);
        dicts.push(d);
    }
    for fr in 0..ft.n() {
        for r in ft.rows[fr] as usize..ft.rows[fr + 1] as usize {
            let e = Event {
                typ: typ[r],
                site: site.to_string(),
                ts: ts[r],
                user: ft.users[ft.user[fr] as usize],
                stable: sd[sc[r] as usize],
                strs: std::array::from_fn(|i| dicts[i][codes[i][r] as usize].to_string()),
            };
            f(e)?;
        }
    }
    Ok(())
}
