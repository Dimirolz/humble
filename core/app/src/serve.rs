//! Runs queries of one site: hbcore plans, all the byte ranges it asks for are read in one batch, hbcore executes.
//! Every query has an etag (its text, its days' segments and log records): the same etag, nothing to compute.
//! Filtered days go through small per-day blocks (src/core/fx.ts); a host with memory keeps them for the next question.
use crate::core::{self, op, Res, E};
use crate::crew::split;
use crate::engine::current_rollup;
use crate::js::J;
use crate::obj;
use crate::site::{Data, DayRow, Ev, Seg, Site, View, Want, ALL, BATCH};
use crate::store::{Op, Reply};
use crate::time::{spans_json, DAY_US};
use hbcore::api::{fx_block, slices, Bench, Execute};
use hbcore::{codec, fx::join_set_blocks};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, OnceLock};

/// bump when results of the same data may change
const ETAG_VERSION: &str = "1";

/// FNV-1a, two 32-bit lanes: an identity, not a security boundary
pub fn hash64(s: &str) -> String {
    let (mut a, mut b) = (0x811c9dc5u32, 0x01000193u32 ^ 0x5bd1e995);
    for c in s.encode_utf16().map(u32::from) {
        a = (a ^ c).wrapping_mul(0x01000193);
        b = (b ^ c ^ (a >> 7)).wrapping_mul(0x01000193);
    }
    format!("{a:08x}{b:08x}")
}

/// how many chunks lead every segment file: its meta and the rollups
pub fn rollup_prefix() -> usize {
    static N: OnceLock<usize> = OnceLock::new();
    *N.get_or_init(|| {
        let j = core::call(op::INFO, &obj! {}, &[]).expect("core info").0;
        j.list("phys").iter().take_while(|p| p.num() >= Some(j.i("ncols") as f64)).count()
    })
}

/// Some chunks of one segment, and the byte ranges to read for them; neighbours share one.
struct Need<'a> {
    seg: &'a Seg,
    phys: Vec<usize>,
    runs: Vec<(u32, u32)>,
}
impl<'a> Need<'a> {
    fn new(seg: &'a Seg, phys: Vec<usize>) -> Need<'a> {
        let mut ids = phys.clone();
        ids.sort();
        let mut runs: Vec<(u32, u32)> = Vec::new();
        for p in &ids {
            let (s, e) = (seg.offs[*p], seg.offs[*p + 1]);
            match runs.last_mut() {
                Some(l) if s <= l.1 + 2048 => l.1 = l.1.max(e),
                _ => runs.push((s, e)),
            }
        }
        Need { seg, phys, runs }
    }
    fn size(&self) -> usize {
        self.runs.iter().map(|r| (r.1 - r.0) as usize).sum()
    }
    fn read(&self, site: &Site) -> Op {
        Op::Read { key: site.key(&format!("seg/{}", self.seg.k)), ranges: self.runs.iter().map(|(s, e)| (*s, e - s)).collect() }
    }
    /// the chunks in the order asked for, in what was read
    fn chunks<'b>(&self, got: &'b [Vec<u8>]) -> Res<Vec<&'b [u8]>> {
        self.phys.iter().map(|p| {
            let (s, e) = (self.seg.offs[*p], self.seg.offs[*p + 1]);
            let i = self.runs.iter().position(|r| r.0 <= s && e <= r.1).unwrap();
            let part = got.get(i).and_then(|b| b.get((s - self.runs[i].0) as usize..(e - self.runs[i].0) as usize));
            part.ok_or_else(|| E::Internal(format!("{}: cut short", self.seg.k)))
        }).collect()
    }
}
fn bytes(r: Result<Reply, String>) -> Res<Vec<Vec<u8>>> {
    match r? {
        Reply::Bytes(b) => Ok(b),
        _ => Err(E::Internal("a read without bytes".into())),
    }
}
fn ids(j: &[J]) -> Vec<usize> {
    j.iter().map(|x| x.num().unwrap_or(0.0) as usize).collect()
}

/// one or more of hbcore's input buffers, there already or still to be read
enum Buf<'a> {
    Own(Vec<u8>),
    Shared(Arc<Vec<u8>>),
    /// a segment's chunks, and what was read for them
    Chunks(Need<'a>, Vec<Vec<u8>>),
    Block(Block<'a>),
}
/// the aggregates of one day under one filter set, to be made
struct Block<'a> {
    /// its name in the cache
    key: String,
    req: J,
    needs: Vec<Need<'a>>,
    /// an open day's part of the log
    tail: Option<Vec<u8>>,
}
impl<'a> Buf<'a> {
    fn needs(&self) -> &[Need<'a>] {
        match self {
            Buf::Chunks(n, _) => std::slice::from_ref(n),
            Buf::Block(b) => &b.needs,
            _ => &[],
        }
    }
    fn size(&self) -> usize {
        self.needs().iter().map(Need::size).sum()
    }
}

#[derive(Clone, Copy)]
pub struct Opts {
    pub rollups: bool,
    /// blocks at all
    pub fx: bool,
    /// blocks before rollups: for a host that keeps blocks for good, as the Worker does. The cache here is small and
    /// empty after a start, so a finished day without filters is read from its rollup, not made from its columns again
    pub prefer: bool,
    /// drop segments outside the time range (exact for visitors and hits, not for sessions): realtime
    pub window: bool,
}
impl Default for Opts {
    fn default() -> Opts {
        Opts { rollups: true, fx: true, prefer: false, window: false }
    }
}

fn day_range(q: &J) -> (i64, i64) {
    let (from, to) = (q.i("from"), q.i("to"));
    (from.div_euclid(DAY_US), (to.max(from + 1) - 1).div_euclid(DAY_US))
}

/// queries that hbcore has planned, on their way
struct Run<'a> {
    req: J,
    bufs: Vec<Buf<'a>>,
}
fn plan<'a>(site: &Site, v: &View, rows: &'a [DayRow], qs: &[&J], o: Opts) -> Res<Run<'a>> {
    let from = qs.iter().map(|q| q.i("from")).min().unwrap_or(0);
    let to = qs.iter().map(|q| q.i("to")).max().unwrap_or(0);
    let (d0, d1) = (from.div_euclid(DAY_US), (to.max(from + 1) - 1).div_euclid(DAY_US));
    let mut segs: BTreeMap<i64, Vec<&'a Seg>> = BTreeMap::new();
    for r in rows.iter().filter(|r| (d0..=d1).contains(&r.day)) {
        let dr = current_rollup(r).map(|g| &g.k);
        let mut v: Vec<&Seg> = r.segs.iter().filter(|g| if g.rollup_only { !o.window && Some(&g.k) == dr } else { !o.window || (g.tmax >= from && g.tmin < to) }).collect();
        v.sort_by_key(|g| (g.seq, g.lo));
        if !v.is_empty() {
            segs.insert(r.day, v);
        }
    }
    let mut tail: BTreeMap<i64, Vec<&Ev>> = BTreeMap::new();
    for e in v.tail().iter().filter(|e| (d0..=d1).contains(&e.day)) {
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
    let mut bufs = Vec::new();
    // filters -> the columns their blocks are made from
    let mut cols: Vec<(J, bool, Vec<usize>)> = Vec::new();
    for p in plan.arr().unwrap_or(&[]) {
        let day = p.i("day");
        let (own, late) = (segs.get(&day).unwrap_or(&none), tail.get(&day).map_or(&[][..], |v| &v[..]));
        let framed = || core::frame(late.iter().map(|e| e.data()));
        for (g, ps) in own.iter().zip(p.list("segs")) {
            let c = ids(ps.list("chunks"));
            if !c.is_empty() {
                bufs.push(Buf::Chunks(Need::new(g, c), vec![]));
            }
        }
        if p.b("tail") {
            bufs.push(Buf::Own(framed()));
        }
        let full: Vec<&Seg> = own.iter().filter(|g| !g.rollup_only).copied().collect();
        for f in p.list("fx") {
            let (filters, k, open) = (f.get("filters").cloned().unwrap_or(J::Null), f.i("k"), f.b("open"));
            let names: Vec<&str> = full.iter().map(|g| &g.k[..]).collect();
            let at = if open { format!("o{}:{}", v.man.log_pos, late.last().map_or(0, |e| e.id)) } else { String::new() };
            let key = format!("fx|{}|{day}|{at}|{k}|{}|{filters}", site.host, names.join(","));
            if let Some(b) = site.env.cache.get(&key) {
                bufs.push(Buf::Shared(b));
                continue;
            }
            let i = match cols.iter().position(|c| c.0 == filters && c.1 == open) {
                Some(i) => i,
                None => {
                    let c = core::call(op::FX_COLS, &obj! {"site": &site.host, "filters": filters.clone(), "open": open}, &[])?.0;
                    cols.push((filters.clone(), open, ids(c.list("chunks"))));
                    cols.len() - 1
                }
            };
            let req = obj! {"site": &site.host, "filters": filters, "k": k, "day": day, "nseg": full.len(), "codec": 1, "open": open};
            bufs.push(Buf::Block(Block { key, req, needs: full.iter().map(|g| Need::new(g, cols[i].2.clone())).collect(), tail: open.then(framed) }));
        }
    }
    Ok(Run { req: req(plan), bufs })
}

/// how many threads this many stored bytes are worth
fn threads(site: &Site, bytes: usize) -> usize {
    (bytes / site.env.tuning.grain.max(1)).clamp(1, site.env.crew.size())
}

/// Reads all that is still missing, in as few batches as their size allows, and makes the filter blocks.
async fn fill(site: &Site<'_>, runs: &mut [Run<'_>]) -> Res<()> {
    let mut left = runs.iter_mut().flat_map(|r| &mut r.bufs).filter(|b| matches!(b, Buf::Chunks(..) | Buf::Block(_))).peekable();
    while left.peek().is_some() {
        let (mut group, mut size) = (Vec::new(), 0);
        while let Some(b) = left.next_if(|b| size == 0 || size + b.size() <= BATCH) {
            size += b.size();
            group.push(b);
        }
        let mut got = site.io.batch(group.iter().flat_map(|b| b.needs()).map(|n| n.read(site)).collect()).await.into_iter();
        let mut blocks = Vec::new();
        for b in group {
            let read = b.needs().iter().map(|_| bytes(got.next().unwrap_or_else(|| Err("no answer to a read".into())))).collect::<Res<Vec<_>>>()?;
            match b {
                Buf::Chunks(_, r) => *r = read.into_iter().flatten().collect(),
                _ => blocks.push((b, read)),
            }
        }
        make(site, blocks)?;
    }
    Ok(())
}
/// Makes filter blocks from what was read for them, all days at once if there are threads. An open day, which is a merge
/// of all its parts, is made in slices of its visitors.
fn make(site: &Site, blocks: Vec<(&mut Buf, Vec<Vec<Vec<u8>>>)>) -> Res<()> {
    let mut todo = Vec::new();
    for (b, read) in &blocks {
        let Buf::Block(b) = &**b else { continue };
        let mut bufs = Vec::new();
        for (n, r) in b.needs.iter().zip(read) {
            bufs.extend(n.chunks(r)?);
        }
        bufs.extend(b.tail.as_deref());
        let size = bufs.iter().map(|b| b.len()).sum::<usize>();
        todo.push((b.req.to_string(), bufs, size, if b.tail.is_some() { threads(site, size) } else { 1 }));
    }
    let pieces: Vec<(usize, (u32, u64))> = todo.iter().enumerate().flat_map(|(i, t)| slices(t.3).map(move |s| (i, s))).collect();
    let most = threads(site, todo.iter().map(|t| t.2).sum());
    let sums = split(site.env.crew, most, pieces.len(), Default::default, |p, (out, bench): &mut (Vec<(usize, Vec<u8>)>, Bench)| {
        let (i, (lo, hi)) = pieces[p];
        out.push((p, fx_block(todo[i].0.as_bytes(), &todo[i].1, lo, hi, bench)?));
        Ok(())
    })?;
    let mut made: Vec<(usize, Vec<u8>)> = sums.into_iter().flat_map(|s| s.0).collect();
    made.sort_unstable_by_key(|m| m.0);
    let mut made = made.into_iter().map(|m| m.1);
    let cuts: Vec<usize> = todo.iter().map(|t| t.3).collect();
    for ((b, _), n) in blocks.into_iter().zip(cuts) {
        let mut parts: Vec<Vec<u8>> = made.by_ref().take(n).collect();
        let x = Arc::new(if n == 1 { parts.remove(0) } else { join_set_blocks(&parts, codec::LZ4)? });
        if let Buf::Block(b) = b {
            site.env.cache.put(std::mem::take(&mut b.key), x.clone(), x.len());
        }
        *b = Buf::Shared(x);
    }
    Ok(())
}
/// the rows of every query
fn execute(site: &Site, r: &Run) -> Res<Vec<Vec<J>>> {
    let mut bufs: Vec<&[u8]> = Vec::new();
    for b in &r.bufs {
        match b {
            Buf::Own(b) => bufs.push(b),
            Buf::Shared(b) => bufs.push(b),
            Buf::Chunks(n, read) => bufs.extend(n.chunks(read)?),
            Buf::Block(_) => return Err(E::Internal("a buffer was not read".into())),
        }
    }
    let (req, width) = (r.req.to_string(), threads(site, bufs.iter().map(|b| b.len()).sum()));
    let doc = hbcore::json::parse(req.as_bytes())?;
    let x = Execute::new(&doc, &bufs, width, site.env.tuning.grain)?;
    let mut sums = split(site.env.crew, width, x.pieces(), || x.start(), |i, sum| Ok(x.add(i, sum)?))?.into_iter();
    let mut sum = sums.next().unwrap_or_else(|| x.start());
    sums.for_each(|s| sum.join(s));
    let r = J::parse(&x.finish(sum)).map_err(E::Internal)?;
    Ok(r.list("results").iter().map(|x| x.list("rows").to_vec()).collect())
}

/// what one query reads: its text, its days' segments and log records
fn etag(q: &J, o: Opts, v: &View, rows: &[DayRow]) -> String {
    use std::fmt::Write;
    let (d0, d1) = day_range(q);
    let mut s = format!("{ETAG_VERSION};{};{}", q.clone().with("id", J::Null), if o.rollups { "r" } else { "n" });
    for r in rows.iter().filter(|r| (d0..=d1).contains(&r.day)) {
        let _ = write!(s, ";{}:", r.day);
        r.segs.iter().for_each(|g| s.push_str(&g.k));
    }
    let mine = || v.tail().iter().filter(|e| (d0..=d1).contains(&e.day));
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
    /// keep the rows in the cache, under their etags: for days that no longer change
    pub keep: bool,
}
pub struct Answer {
    pub etags: Vec<String>,
    /// None: the client has this one already
    pub rows: Vec<Option<Vec<J>>>,
    pub etag: Option<String>,
    pub rt: Option<J>,
    pub meta: Option<J>,
}

fn window(now: i64) -> (i64, i64) {
    (now - 300_000_000, now + 60_000_000)
}
/// the UTC days these queries and realtime read, [from, to)
pub fn days(qs: &[J], rt: Option<i64>) -> (i64, i64) {
    let d: Vec<(i64, i64)> = qs.iter().map(day_range).chain(rt.map(window).map(|w| (w.0.div_euclid(DAY_US), w.1.div_euclid(DAY_US)))).collect();
    (d.iter().map(|d| d.0).min().unwrap_or(0), d.iter().map(|d| d.1 + 1).max().unwrap_or(0))
}

pub async fn serve(site: &Site<'_>, v: &View, qs: &[J], a: Ask<'_>) -> Res<Answer> {
    if qs.iter().any(|q| q.s("site") != site.host) {
        return Err(E::Bad("one site per call".into()));
    }
    let range = if a.meta { (-ALL, ALL) } else { days(qs, a.rt) };
    let Data { rows, .. } = site.data(v, Want { days: Some(range), ..Want::default() }).await?;
    let etags: Vec<String> = qs.iter().map(|q| etag(q, a.opts, v, &rows)).collect();
    let all = a.combined.map(|(f, _)| f(&etags));
    let same = all.is_some() && all.as_deref() == a.combined.and_then(|c| c.1);
    let name = |i: usize| format!("rows|{}|{}", site.host, etags[i]);
    let mut out: Vec<Option<Vec<J>>> = (0..qs.len()).map(|i| site.env.cache.get::<Vec<J>>(&name(i)).filter(|_| a.keep).map(|r| r.to_vec())).collect();
    let todo: Vec<usize> = (0..qs.len()).filter(|i| !same && out[*i].is_none() && a.have.is_none_or(|h| h[*i].as_ref() != Some(&etags[*i]))).collect();
    let mut runs = Vec::new();
    if !todo.is_empty() {
        runs.push(plan(site, v, &rows, &todo.iter().map(|i| &qs[*i]).collect::<Vec<_>>(), a.opts)?);
    }
    if let Some((from, to)) = a.rt.map(window) {
        let base = obj! {"site": &site.host, "from": from, "to": to, "tz": "UTC"};
        let pages = base.clone().with("id", "pages").with("group_by", "path").with("limit", 5);
        runs.push(plan(site, v, &rows, &[&base.with("id", "totals"), &pages], Opts { window: true, ..a.opts })?);
    }
    fill(site, &mut runs).await?;
    let mut runs = runs.iter();
    if !todo.is_empty() {
        for (i, r) in todo.iter().zip(execute(site, runs.next().unwrap())?) {
            if a.keep {
                site.env.cache.put(name(*i), Arc::new(r.clone()), r.len() * 600);
            }
            out[*i] = Some(r);
        }
    }
    let rt = match (a.rt, runs.next()) {
        (Some(now), Some(r)) => {
            let mut r = execute(site, r)?;
            Some(obj! {"totals": r[0].first().cloned().unwrap_or(J::Null), "pages": r.remove(1), "now": now})
        }
        _ => None,
    };
    let meta = a.meta.then(|| {
        let days = || rows.iter().filter(|r| !r.segs.is_empty()).map(|r| r.day).chain(v.tail().iter().map(|e| e.day));
        obj! {"firstDay": days().min(), "lastDay": days().max(), "newest": rows.iter().flat_map(|r| &r.segs).map(|g| g.tmax).max().unwrap_or(0).max(0)}
    });
    Ok(Answer { etags, rows: out, etag: all, rt, meta })
}
