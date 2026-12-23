//! Runs queries of one site: the core plans, this reads the byte ranges it asks for, the core executes.
//! Every query has an etag (its text, its days' segments and log records): the same etag, nothing to compute.
//! Filtered days go through a cache of small per-day blocks (src/core/fx.ts), in memory only.
use crate::core::{self, op, Res, E};
use crate::engine::current_rollup;
use crate::js::J;
use crate::obj;
use crate::site::{Ev, Seg, Site, Snap};
use crate::time::{spans_json, DAY_US};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

/// bump when results of the same data may change
const ETAG_VERSION: &str = "1";
/// memory for filter blocks, per site
const BLOCKS_MAX: usize = 16 << 20;

/// FNV-1a, two 32-bit lanes: an identity, not a security boundary
pub fn hash64(s: &str) -> String {
    let (mut a, mut b) = (0x811c9dc5u32, 0x01000193u32 ^ 0x5bd1e995);
    for c in s.encode_utf16().map(u32::from) {
        a = (a ^ c).wrapping_mul(0x01000193);
        b = (b ^ c ^ (a >> 7)).wrapping_mul(0x01000193);
    }
    format!("{a:08x}{b:08x}")
}

/// Filter blocks by age of use.
#[derive(Default)]
pub struct Blocks {
    m: HashMap<String, (Arc<Vec<u8>>, u64)>,
    by_use: BTreeMap<u64, String>,
    clock: u64,
    bytes: usize,
}
impl Blocks {
    fn get(&mut self, k: &str) -> Option<Arc<Vec<u8>>> {
        self.clock += 1;
        let (b, at) = self.m.get_mut(k)?;
        let key = self.by_use.remove(at)?;
        *at = self.clock;
        self.by_use.insert(self.clock, key);
        Some(b.clone())
    }
    fn put(&mut self, k: String, b: Arc<Vec<u8>>) {
        self.clock += 1;
        self.bytes += b.len() + k.len() * 2 + 100;
        self.by_use.insert(self.clock, k.clone());
        if let Some((old, at)) = self.m.insert(k.clone(), (b, self.clock)) {
            self.by_use.remove(&at);
            self.bytes -= old.len() + k.len() * 2 + 100;
        }
        while self.bytes > BLOCKS_MAX {
            let Some((_, k)) = self.by_use.pop_first() else { break };
            if let Some((b, _)) = self.m.remove(&k) {
                self.bytes -= b.len() + k.len() * 2 + 100;
            }
        }
    }
}

/// how many chunks lead every segment file: its meta and the rollups
pub fn rollup_prefix() -> usize {
    static N: OnceLock<usize> = OnceLock::new();
    *N.get_or_init(|| {
        let j = core::call(op::INFO, &obj! {}, &[]).expect("core info").0;
        j.list("phys").iter().take_while(|p| p.num() >= Some(j.i("ncols") as f64)).count()
    })
}

/// These chunks of a segment, in the order given; neighbours share one read.
fn chunks(site: &Site, g: &Seg, phys: &[usize]) -> Res<Vec<Vec<u8>>> {
    let mut ids = phys.to_vec();
    ids.sort();
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for p in &ids {
        let (s, e) = (g.offs[*p], g.offs[*p + 1]);
        match runs.last_mut() {
            Some(l) if s <= l.1 + 2048 => l.1 = l.1.max(e),
            _ => runs.push((s, e)),
        }
    }
    let got = site.ranges(&g.k, &runs.iter().map(|(s, e)| (*s, e - s)).collect::<Vec<_>>())?;
    Ok(phys.iter().map(|p| {
        let (s, e) = (g.offs[*p], g.offs[*p + 1]);
        let i = runs.iter().position(|r| r.0 <= s && e <= r.1).unwrap();
        got[i][(s - runs[i].0) as usize..(e - runs[i].0) as usize].to_vec()
    }).collect())
}
fn ids(j: &[J]) -> Vec<usize> {
    j.iter().map(|x| x.num().unwrap_or(0.0) as usize).collect()
}

/// the aggregates of one day under one filter set
fn block(site: &Site, day: i64, segs: &[&Seg], f: &J, tail: &[&Arc<Ev>], snap: &Snap) -> Res<Arc<Vec<u8>>> {
    let (filters, k, open) = (f.get("filters").cloned().unwrap_or(J::Null), f.i("k"), f.b("open"));
    let ks: Vec<&str> = segs.iter().map(|g| &g.k[..]).collect();
    let at = if open { format!("o{}:{}", snap.log_pos, tail.last().map_or(0, |e| e.id)) } else { String::new() };
    let key = format!("{day}|{at}|{k}|{}|{filters}", ks.join(","));
    if let Some(b) = site.blocks.lock().unwrap().get(&key) {
        return Ok(b);
    }
    let cols = core::call(op::FX_COLS, &obj! {"site": &site.host, "filters": filters.clone(), "open": open}, &[])?.0;
    let phys = ids(cols.list("chunks"));
    let mut bufs = Vec::new();
    for g in segs {
        bufs.extend(chunks(site, g, &phys)?);
    }
    if open {
        bufs.push(core::frame(tail.iter().map(|e| &e.data[..])));
    }
    let req = obj! {"site": &site.host, "filters": filters, "k": k, "day": day, "nseg": segs.len(), "codec": 1, "open": open};
    let b = Arc::new(core::call(op::FX_BLOCK, &req, &bufs.iter().map(|b| &b[..]).collect::<Vec<_>>())?.1.remove(0));
    site.blocks.lock().unwrap().put(key, b.clone());
    Ok(b)
}

#[derive(Clone, Copy)]
pub struct Opts {
    pub rollups: bool,
    /// blocks at all, and blocks before rollups
    pub fx: bool,
    pub prefer: bool,
    /// drop segments outside the time range (exact for visitors and hits, not for sessions): realtime
    pub window: bool,
}
impl Default for Opts {
    fn default() -> Opts {
        Opts { rollups: true, fx: true, prefer: true, window: false }
    }
}

fn day_range(q: &J) -> (i64, i64) {
    let (from, to) = (q.i("from"), q.i("to"));
    (from.div_euclid(DAY_US), (to.max(from + 1) - 1).div_euclid(DAY_US))
}

/// The rows of every query, over one snapshot.
fn run(site: &Site, snap: &Snap, qs: &[&J], o: Opts) -> Res<Vec<Vec<J>>> {
    let from = qs.iter().map(|q| q.i("from")).min().unwrap_or(0);
    let to = qs.iter().map(|q| q.i("to")).max().unwrap_or(0);
    let (d0, d1) = (from.div_euclid(DAY_US), (to.max(from + 1) - 1).div_euclid(DAY_US));
    let mut segs: BTreeMap<i64, Vec<&Seg>> = BTreeMap::new();
    for r in snap.rows.iter().filter(|r| (d0..=d1).contains(&r.day)) {
        let dr = current_rollup(r).map(|g| &g.k);
        let mut v: Vec<&Seg> = r.segs.iter().filter(|g| if g.rollup_only { !o.window && Some(&g.k) == dr } else { !o.window || (g.tmax >= from && g.tmin < to) }).collect();
        v.sort_by_key(|g| (g.seq, g.lo));
        if !v.is_empty() {
            segs.insert(r.day, v);
        }
    }
    let mut tail: BTreeMap<i64, Vec<&Arc<Ev>>> = BTreeMap::new();
    for e in snap.tail.iter().filter(|e| (d0..=d1).contains(&e.day)) {
        tail.entry(e.day).or_default().push(e);
    }
    let queries: Vec<J> = qs.iter().map(|q| (*q).clone().with("spans", spans_json(q.s("tz"), q.i("from"), q.i("to")))).collect();
    let none = Vec::new();
    let days: Vec<J> = segs.keys().chain(tail.keys()).copied().collect::<BTreeSet<_>>().into_iter().map(|d| {
        let s: Vec<J> = segs.get(&d).unwrap_or(&none).iter().map(|g| if g.rollup_only { obj! {"sealed": true, "rollup_only": true} } else { obj! {"sealed": g.sealed} }).collect();
        obj! {"day": d, "tail": tail.contains_key(&d), "segs": s}
    }).collect();
    let fx = o.fx && !o.window;
    let req = |days: J| obj! {"queries": queries.clone(), "days": days, "use_rollups": o.rollups, "fx": fx, "fx_open": fx, "fx_prefer": fx && o.prefer};
    let plan = core::call(op::PLAN, &req(J::Arr(days)), &[])?.0.get("days").cloned().unwrap_or(J::Null);
    let mut bufs: Vec<Vec<u8>> = Vec::new();
    for p in plan.arr().unwrap_or(&[]) {
        let day = p.i("day");
        let (own, late) = (segs.get(&day).unwrap_or(&none), tail.get(&day).map_or(&[][..], |v| &v[..]));
        for (g, ps) in own.iter().zip(p.list("segs")) {
            let c = ids(ps.list("chunks"));
            if !c.is_empty() {
                bufs.extend(chunks(site, g, &c)?);
            }
        }
        if p.b("tail") {
            bufs.push(core::frame(late.iter().map(|e| &e.data[..])));
        }
        let full: Vec<&Seg> = own.iter().filter(|g| !g.rollup_only).copied().collect();
        for f in p.list("fx") {
            bufs.push(block(site, day, &full, f, late, snap)?.to_vec());
        }
    }
    let r = core::call(op::EXECUTE, &req(plan), &bufs.iter().map(|b| &b[..]).collect::<Vec<_>>())?.0;
    Ok(r.list("results").iter().map(|x| x.list("rows").to_vec()).collect())
}

/// Not more heavy requests at once than cores: the rest wait instead of multiplying the memory.
struct Gate(Mutex<usize>, Condvar);
struct Pass(&'static Gate);
fn gate() -> Pass {
    static G: OnceLock<Gate> = OnceLock::new();
    let g = G.get_or_init(|| Gate(Mutex::new(std::thread::available_parallelism().map_or(2, |n| n.get())), Condvar::new()));
    let mut n = g.1.wait_while(g.0.lock().unwrap(), |n| *n == 0).unwrap();
    *n -= 1;
    Pass(g)
}
impl Drop for Pass {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap() += 1;
        self.0 .1.notify_one();
    }
}

/// what one query reads: its text, its days' segments and log records
fn etag(q: &J, o: Opts, snap: &Snap) -> String {
    use std::fmt::Write;
    let (d0, d1) = day_range(q);
    let mut s = format!("{ETAG_VERSION};{};{}", q.clone().with("id", J::Null), if o.rollups { "r" } else { "n" });
    for r in snap.rows.iter().filter(|r| (d0..=d1).contains(&r.day)) {
        let _ = write!(s, ";{}:", r.day);
        r.segs.iter().for_each(|g| s.push_str(&g.k));
    }
    let mine = || snap.tail.iter().filter(|e| (d0..=d1).contains(&e.day));
    let _ = write!(s, ";t{}:{}", mine().count(), mine().last().map_or(0, |e| e.id));
    hash64(&s)
}

#[derive(Default)]
pub struct Ask<'a> {
    pub opts: Opts,
    /// etags the client holds, one per query
    pub have: Option<&'a [Option<String>]>,
    /// one etag for the whole answer; when it is `.1`, nothing is computed
    pub combined: Option<(&'a dyn Fn(&[String]) -> String, Option<&'a str>)>,
    /// realtime too: the five minutes before this time
    pub rt: Option<i64>,
    /// the first and last day with data and the newest event
    pub meta: bool,
}
pub struct Answer {
    pub etags: Vec<String>,
    /// None: the client has this one already
    pub rows: Vec<Option<Vec<J>>>,
    pub etag: Option<String>,
    pub rt: Option<J>,
    pub meta: Option<J>,
}

pub fn serve(site: &Site, qs: &[J], a: Ask) -> Res<Answer> {
    if qs.iter().any(|q| q.s("site") != site.host) {
        return Err(E::Bad("one site per call".into()));
    }
    let win = a.rt.map(|now| (now - 300_000_000, now + 60_000_000));
    let days: Vec<(i64, i64)> = qs.iter().map(day_range).chain(win.map(|w| (w.0.div_euclid(DAY_US), w.1.div_euclid(DAY_US)))).collect();
    let (d0, d1) = if a.meta { (-1_000_000_000, 1_000_000_000) } else { (days.iter().map(|d| d.0).min().unwrap_or(0), days.iter().map(|d| d.1).max().unwrap_or(-1)) };
    let _pass = gate();
    let snap = site.snapshot(d0, d1);
    let etags: Vec<String> = qs.iter().map(|q| etag(q, a.opts, &snap)).collect();
    let all = a.combined.map(|(f, _)| f(&etags));
    let same = all.is_some() && all.as_deref() == a.combined.and_then(|c| c.1);
    let todo: Vec<usize> = (0..qs.len()).filter(|i| !same && a.have.is_none_or(|h| h[*i].as_ref() != Some(&etags[*i]))).collect();
    let mut rows = vec![None; qs.len()];
    if !todo.is_empty() {
        let r = run(site, &snap, &todo.iter().map(|i| &qs[*i]).collect::<Vec<_>>(), a.opts)?;
        todo.iter().zip(r).for_each(|(i, r)| rows[*i] = Some(r));
    }
    let rt = match (a.rt, win) {
        (Some(now), Some((from, to))) => {
            let base = obj! {"site": &site.host, "from": from, "to": to, "tz": "UTC"};
            let pages = base.clone().with("id", "pages").with("group_by", "path").with("limit", 5);
            let mut r = run(site, &snap, &[&base.with("id", "totals"), &pages], Opts { window: true, ..a.opts })?;
            Some(obj! {"totals": r[0].first().cloned().unwrap_or(J::Null), "pages": r.remove(1), "now": now})
        }
        _ => None,
    };
    let meta = a.meta.then(|| {
        let days = || snap.rows.iter().filter(|r| !r.segs.is_empty()).map(|r| r.day).chain(snap.tail.iter().map(|e| e.day));
        obj! {"firstDay": days().min(), "lastDay": days().max(), "newest": snap.rows.iter().flat_map(|r| &r.segs).map(|g| g.tmax).max().unwrap_or(0).max(0)}
    });
    Ok(Answer { etags, rows, etag: all, rt, meta })
}
