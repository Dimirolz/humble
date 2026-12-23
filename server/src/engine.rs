//! What to compact next: the policy of the Cloudflare version's src/core/engine.ts, as a pure function.
//!
//!   merge   a run of small parts of an open day becomes one segment (at most M events)
//!   split, seal   a closed day becomes ceil(n / M) shards by visitor range, each with rollups
//!   rollup  the shards' rollups are summed, so a dashboard reads one per day
//! Every step gives the same totals, so a step that a crash cut off is just done again.
use crate::site::{DayRow, Seg};

pub const FULL_HI: u64 = 1 << 32;
/// the most events of one segment
const M: i64 = 50_000;
const FANOUT: usize = 4;

pub struct Action {
    pub kind: &'static str,
    pub inputs: Vec<Seg>,
    pub ranges: Vec<(u64, u64)>,
}

fn shard_ranges(s: u64) -> Vec<(u64, u64)> {
    (0..s).map(|j| (j * FULL_HI / s, (j + 1) * FULL_HI / s)).collect()
}

pub fn plan_day(row: &DayRow, closed: bool) -> Option<Action> {
    #[cfg(feature = "faults")]
    let m = std::env::var("HUMBLE_M").ok().and_then(|m| m.parse().ok()).unwrap_or(M); // the crash test splits small days
    #[cfg(not(feature = "faults"))]
    let m = M;
    plan_with(row, closed, m)
}
fn plan_with(row: &DayRow, closed: bool, m: i64) -> Option<Action> {
    let mut segs: Vec<&Seg> = row.segs.iter().filter(|g| !g.rollup_only).collect();
    segs.sort_by_key(|g| g.seq);
    if segs.is_empty() {
        return None;
    }
    if !closed {
        return small_run(&segs, m, FANOUT);
    }
    let own = |v: Vec<&Seg>| v.into_iter().cloned().collect::<Vec<_>>();
    if segs.iter().all(|g| g.sealed) {
        return (segs.len() > 1 && current_rollup(row).is_none()).then(|| Action { kind: "rollup", inputs: own(segs), ranges: vec![] });
    }
    let total: i64 = segs.iter().map(|g| g.n).sum();
    let s = ((total + m - 1) / m).max(1) as u64;
    // many small parts: merge them before splitting
    if s > 1 {
        if let Some(a) = small_run(&segs, m, 2) {
            return Some(a);
        }
    }
    let ranges = shard_ranges(s);
    let over = |g: &Seg| ranges.iter().filter(|(lo, hi)| *lo < g.hi && g.lo < *hi).copied().collect::<Vec<_>>();
    // the largest segment that spans several ranges is split first
    let mut wide: Vec<&&Seg> = segs.iter().filter(|g| over(g).len() > 1).collect();
    wide.sort_by_key(|g| -g.n);
    if let Some(w) = wide.first() {
        return Some(Action { kind: "split", inputs: vec![(**w).clone()], ranges: over(w).iter().map(|(lo, hi)| (*lo.max(&w.lo), *hi.min(&w.hi))).collect() });
    }
    for (lo, hi) in ranges {
        let mine: Vec<&Seg> = segs.iter().filter(|g| g.lo >= lo && g.hi <= hi).copied().collect();
        if mine.len() > 1 || (mine.len() == 1 && !mine[0].sealed) {
            return Some(Action { kind: "seal", inputs: own(mine), ranges: vec![(lo, hi)] });
        }
    }
    None
}

/// The day's rollup, if it still sums exactly the day's shards.
pub fn current_rollup(row: &DayRow) -> Option<&Seg> {
    let r = row.segs.iter().find(|g| g.rollup_only)?;
    let shards = || row.segs.iter().filter(|g| !g.rollup_only);
    (shards().count() > 1 && shards().all(|g| g.sealed) && shards().map(|g| g.n).sum::<i64>() == r.n).then_some(r)
}

/// The oldest run (in log order) of at least `fanout` small full-range parts, up to m events.
fn small_run(segs: &[&Seg], m: i64, fanout: usize) -> Option<Action> {
    let (mut run, mut sum): (Vec<&Seg>, i64) = (vec![], 0);
    for g in segs {
        let small = !g.sealed && g.lo == 0 && g.hi == FULL_HI && g.n < m / 2;
        if small && sum + g.n <= m {
            run.push(g);
            sum += g.n;
            continue;
        }
        if run.len() >= fanout {
            break;
        }
        run = if small { vec![g] } else { vec![] };
        sum = if small { g.n } else { 0 };
    }
    (run.len() >= fanout).then(|| Action { kind: "merge", inputs: run.into_iter().cloned().collect(), ranges: vec![(0, FULL_HI)] })
}
