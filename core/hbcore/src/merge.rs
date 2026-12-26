//! LSM merge of segments: days of one (site, UTC day), each with rows sorted by (visitor, ts), merged
//! into one day without re-sorting events or hashing strings. Visitors are k-way merged (heap over the
//! inputs' sorted id lists); a visitor's rows from several inputs are merged by ts, earlier inputs
//! first on ties, so merging parts in log order gives exactly `day::build` of the concatenated events.
//! Dictionaries are rebuilt as the sorted union of the values the output rows use; sessions, per-visitor
//! storage and session facts are derived again, as `build` does.
//!
//! A visitor range [lo, hi) over the first 4 id bytes (big-endian) restricts the output to the
//! visitors in it. Visitor ids are SHA-256 output, so ranges split a day evenly, and a day split into
//! disjoint ranges ("shards") is additive: visitors and sessions never cross shards.
use crate::day::{self, Day, NCOLS};
use crate::event::{self, NDIMS};
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::collections::BinaryHeap;
use alloc::vec::Vec;
use core::cmp::Reverse;

pub const FULL_HI: u64 = 1 << 32;

pub fn prefix(id: &[u8]) -> u32 {
    u32::from_be_bytes(id[0..4].try_into().unwrap())
}

/// First visitor index whose prefix is >= p (ids sorted).
fn lower_bound(d: &Day, p: u64) -> usize {
    let (mut a, mut b) = (0usize, d.nusers as usize);
    while a < b {
        let m = (a + b) / 2;
        if (prefix(&d.user_ids[16 * m..16 * m + 4]) as u64) < p {
            a = m + 1;
        } else {
            b = m;
        }
    }
    a
}

/// Columns every input must have.
pub const REQUIRED: [usize; 5] = [day::C_HEADER, day::C_TS, day::C_TYP, day::C_USER_ROWS, day::C_USER_IDS];

/// Sorted union of the used values of every input's (sorted) dictionary for dim, plus "" (code 0), by a
/// k-way merge; fills remap[input][code] = output code for used codes.
fn union_dicts<'a>(ins: &[&Day<'a>], dim: usize, used: &[Vec<bool>], remap: &mut Vec<Vec<u32>>) -> Vec<&'a [u8]> {
    remap.clear();
    remap.extend(ins.iter().map(|d| alloc::vec![0u32; d.dims[dim].dict.len()]));
    let next_used = |i: usize, from: usize| (from..used[i].len()).find(|&c| used[i][c]);
    let mut heap: BinaryHeap<Reverse<(&'a [u8], usize, usize)>> = BinaryHeap::with_capacity(ins.len());
    for i in 0..ins.len() {
        if let Some(c) = next_used(i, 0) {
            heap.push(Reverse((ins[i].dims[dim].dict[c], i, c)));
        }
    }
    let mut dict: Vec<&'a [u8]> = alloc::vec![&b""[..]];
    while let Some(Reverse((v, i, c))) = heap.pop() {
        if *dict.last().unwrap() != v {
            dict.push(v);
        }
        remap[i][c] = (dict.len() - 1) as u32;
        if let Some(c2) = next_used(i, c + 1) {
            heap.push(Reverse((ins[i].dims[dim].dict[c2], i, c2)));
        }
    }
    dict
}

pub fn merge<'a>(site: &'a [u8], dayn: i64, ins: &[&Day<'a>], lo: u32, hi: u64) -> Result<Day<'a>> {
    if hi > FULL_HI || (lo as u64) >= hi {
        return Err(Error::BadMessage);
    }
    for d in ins {
        if d.site != site || d.day != dayn {
            return Err(Error::WrongSiteOrDay);
        }
        if REQUIRED.iter().any(|&c| !d.has[c]) {
            return Err(Error::BadQuery);
        }
    }
    let k = ins.len();
    // visitor ranges per input, then a heap of (id, input, user)
    let mut cur = Vec::with_capacity(k);
    let mut end = Vec::with_capacity(k);
    let mut heap: BinaryHeap<Reverse<([u8; 16], usize)>> = BinaryHeap::with_capacity(k);
    // how much there will be: rows exactly, visitors at most
    let (mut n, mut nu) = (0, 0);
    for (i, d) in ins.iter().enumerate() {
        let (u0, u1) = (lower_bound(d, lo as u64), lower_bound(d, hi));
        cur.push(u0);
        end.push(u1);
        n += (d.user_start[u1] - d.user_start[u0]) as usize;
        nu += u1 - u0;
        if u0 < u1 {
            heap.push(Reverse((d.user_id(u0), i)));
        }
    }
    let mut out = Day { site, day: dayn, ts: Vec::with_capacity(n), typ: Vec::with_capacity(n), user_start: Vec::with_capacity(nu + 1), ..Default::default() };
    // per output row: (input, row, user in input)
    let mut src: Vec<(u32, u32, u32)> = Vec::with_capacity(n);
    let mut uids: Vec<u8> = Vec::with_capacity(16 * nu);
    let mut rows: Vec<(i64, u32, u32, u32)> = Vec::new();
    let mut group: Vec<usize> = Vec::new();
    // per output visitor, the (input, visitor in input) pairs it came from
    let mut upairs: Vec<(u32, u32)> = Vec::with_capacity(nu);
    let mut upair_start: Vec<u32> = Vec::with_capacity(nu + 1);
    while let Some(Reverse((id, i0))) = heap.pop() {
        group.clear();
        group.push(i0);
        while let Some(Reverse((id2, i))) = heap.peek() {
            if *id2 != id {
                break;
            }
            group.push(*i);
            heap.pop();
        }
        group.sort_unstable();
        rows.clear();
        upair_start.push(upairs.len() as u32);
        for &i in &group {
            let d = ins[i];
            let u = cur[i];
            upairs.push((i as u32, u as u32));
            for r in d.user_start[u] as usize..d.user_start[u + 1] as usize {
                rows.push((d.ts[r], i as u32, r as u32, u as u32));
            }
            cur[i] += 1;
            if cur[i] < end[i] {
                let next = d.user_id(cur[i]);
                if next <= id {
                    return Err(Error::BadEncoding); // ids must be strictly increasing
                }
                heap.push(Reverse((next, i)));
            }
        }
        // (ts, input, row): ties keep input order, then row order
        rows.sort_unstable();
        out.user_start.push(src.len() as u32);
        uids.extend_from_slice(&id);
        for &(ts, i, r, u) in &rows {
            out.ts.push(ts);
            out.typ.push(ins[i as usize].typ[r as usize]);
            src.push((i, r, u));
        }
    }
    upair_start.push(upairs.len() as u32);
    let n = src.len();
    if n > u32::MAX as usize {
        return Err(Error::OutOfMemory);
    }
    out.n = n as u32;
    out.user_start.push(n as u32);
    out.nusers = (uids.len() / 16) as u32;
    out.user_ids = Cow::Owned(uids);
    day::derive_sessions(&mut out);
    let mut used: Vec<Vec<bool>> = Vec::with_capacity(k);
    let mut remap: Vec<Vec<u32>> = Vec::with_capacity(k);
    for dim in 0..NDIMS {
        let (dc, cc) = (day::dict_col(dim), day::codes_col(dim));
        if !ins.iter().all(|d| d.has[dc] && d.has[cc]) {
            continue;
        }
        used.clear();
        used.extend(ins.iter().map(|d| alloc::vec![false; d.dims[dim].dict.len()]));
        let per_user = ins.iter().all(|d| d.dims[dim].per_user);
        if per_user {
            for &(i, u) in &upairs {
                used[i as usize][ins[i as usize].dims[dim].codes[u as usize] as usize] = true;
            }
        } else {
            for &(i, r, u) in &src {
                let c = ins[i as usize].code(dim, r as usize, u as usize) as usize;
                used[i as usize][c] = true;
            }
        }
        let mut dict = union_dicts(ins, dim, &used, &mut remap);
        // per-visitor in every input: one code per output visitor, unless its inputs disagree
        let mut done = false;
        if per_user {
            let nu = out.nusers as usize;
            let mut codes: Vec<u32> = Vec::with_capacity(nu);
            let mut same = true;
            for uo in 0..nu {
                let ps = &upairs[upair_start[uo] as usize..upair_start[uo + 1] as usize];
                let code = |&(i, u): &(u32, u32)| remap[i as usize][ins[i as usize].dims[dim].codes[u as usize] as usize];
                let c0 = code(&ps[0]);
                if ps[1..].iter().any(|p| code(p) != c0) {
                    same = false;
                    break;
                }
                codes.push(c0);
            }
            if same {
                out.dims[dim] = day::DimData { dict_n: dict.len() as u32, width: crate::enc::width_for(dict.len()), per_user: true, codes, dict: core::mem::take(&mut dict) };
                done = true;
            }
        }
        if !done {
            let codes: Vec<u32> =
                src.iter().map(|&(i, r, u)| remap[i as usize][ins[i as usize].code(dim, r as usize, u as usize) as usize]).collect();
            day::set_dim(&mut out, dim, dict, codes);
        }
        out.has[dc] = true;
        out.has[cc] = true;
    }
    day::session_facts(&mut out);
    for c in [day::C_HEADER, day::C_TS, day::C_TYP, day::C_USER_ROWS, day::C_USER_IDS, day::C_USER_SESS, day::C_SESS_ROWS, day::C_SESS_PV, day::C_SESS_DUR] {
        out.has[c] = true;
    }
    if out.has[day::dict_col(event::dim::PATH)] {
        out.has[day::C_SESS_ENTRY] = true;
        out.has[day::C_SESS_EXIT] = true;
    }
    let _ = NCOLS;
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::event::{Event, DAY_US, TYPE_CUSTOM, TYPE_PAGEVIEW};
    use crate::{rollup, seg};
    use alloc::vec::Vec;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    const PATHS: [&[u8]; 6] = [b"/", b"/a", b"/b", b"/c/d", b"/e", b""];
    const COUNTRIES: [&[u8]; 4] = [b"DE", b"GE", b"US", b""];

    /// events of one day in log (arrival) order: ts non-decreasing with occasional equal ts
    pub fn gen(seed: u64, n: usize, nusers: u64, day: i64) -> Vec<Event<'static>> {
        let mut r = Rng(seed | 1);
        let mut ts = day * DAY_US + r.below(3_600_000_000) as i64;
        let mut out = Vec::new();
        for _ in 0..n {
            if r.below(5) != 0 {
                ts += r.below(600_000_000) as i64;
            }
            if ts >= (day + 1) * DAY_US {
                break;
            }
            let u = r.below(nusers);
            let mut user = [0u8; 16];
            // spread visitors over the id space like SHA-256 output
            let h = u.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (u << 7);
            user[..8].copy_from_slice(&h.to_be_bytes());
            user[8..].copy_from_slice(&u.to_le_bytes());
            let mut strs = [&b""[..]; NDIMS];
            strs[event::dim::PATH] = PATHS[r.below(6) as usize];
            strs[event::dim::COUNTRY] = COUNTRIES[(u % 4) as usize];
            strs[event::dim::REF_HOST] = if r.below(3) == 0 { b"news.test" } else { b"" };
            let typ = if r.below(8) == 0 { TYPE_CUSTOM } else { TYPE_PAGEVIEW };
            if typ == TYPE_CUSTOM {
                strs[event::dim::EVENT_NAME] = b"signup";
            }
            out.push(Event { typ, site: b"s", ts, user, strs });
        }
        out
    }

    fn enc(d: &Day) -> Vec<u8> {
        day::encode(d).blob
    }

    #[test]
    fn shard_bounds_are_half_open() {
        // visitors whose id prefix sits exactly on a shard boundary belong to the upper shard only
        let day = 20_000;
        let mut evs = gen(7, 400, 40, day);
        let cut = (FULL_HI / 3) as u32;
        for (i, e) in evs.iter_mut().enumerate() {
            let mut id = e.user;
            let p = match i % 4 { 0 => cut - 1, 1 => cut, 2 => cut + 1, _ => prefix(&id) };
            id[..4].copy_from_slice(&p.to_be_bytes());
            e.user = id;
        }
        let whole = day::build(b"s", day, &evs).unwrap();
        let a = merge(b"s", day, &[&whole], 0, cut as u64).unwrap();
        let b = merge(b"s", day, &[&whole], cut, FULL_HI).unwrap();
        assert_eq!(a.n + b.n, whole.n);
        assert_eq!(a.nusers + b.nusers, whole.nusers);
        for u in 0..b.nusers as usize {
            assert!(prefix(&b.user_id(u)) >= cut);
        }
        for u in 0..a.nusers as usize {
            assert!(prefix(&a.user_id(u)) < cut);
        }
    }

    #[test]
    fn merge_of_parts_equals_build() {
        for seed in 1..40u64 {
            let day = 20_000;
            let evs = gen(seed, 50 + (seed as usize * 37) % 900, 1 + seed % 60, day);
            let whole = day::build(b"s", day, &evs).unwrap();
            // cut into 1..6 parts in log order
            let k = 1 + (seed as usize % 6);
            let mut parts = Vec::new();
            let step = evs.len().div_ceil(k).max(1);
            for c in evs.chunks(step) {
                parts.push(day::build(b"s", day, c).unwrap());
            }
            let ins: Vec<&Day> = parts.iter().collect();
            let m = merge(b"s", day, &ins, 0, FULL_HI).unwrap();
            assert_eq!(enc(&m), enc(&whole), "seed {seed}");
            // merging merges (two levels) gives the same
            if parts.len() >= 2 {
                let half = parts.len() / 2;
                let a = merge(b"s", day, &ins[..half], 0, FULL_HI).unwrap();
                let b = merge(b"s", day, &ins[half..], 0, FULL_HI).unwrap();
                let m2 = merge(b"s", day, &[&a, &b], 0, FULL_HI).unwrap();
                assert_eq!(enc(&m2), enc(&whole), "seed {seed} two levels");
            }
            // shards: the events of the shard's visitors, built alone, give the same bytes; sums add up
            let s = 1 + seed % 5;
            let mut nsum = (0u32, 0u32, 0u32);
            let mut shard_rollups = Vec::new();
            for j in 0..s {
                let lo = (j * FULL_HI / s) as u32;
                let hi = (j + 1) * FULL_HI / s;
                let sh = merge(b"s", day, &ins, lo, hi).unwrap();
                let mine: Vec<Event> = evs.iter().copied().filter(|e| (prefix(&e.user) as u64) >= lo as u64 && (prefix(&e.user) as u64) < hi).collect();
                if mine.is_empty() {
                    assert_eq!(sh.n, 0);
                    continue;
                }
                assert_eq!(enc(&sh), enc(&day::build(b"s", day, &mine).unwrap()), "seed {seed} shard {j}");
                nsum = (nsum.0 + sh.n, nsum.1 + sh.nusers, nsum.2 + sh.nsess);
                shard_rollups.push(rollup::build(&sh));
            }
            assert_eq!(nsum, (whole.n, whole.nusers, whole.nsess));
            // the day rollup: summed shard rollups == the rollup of the whole day, byte for byte
            let sum = rollup::sum(&shard_rollups).unwrap();
            assert_eq!(rollup::encode(&sum).blob, rollup::encode(&rollup::build(&whole)).blob, "seed {seed} day rollup");
        }
    }

    /// A day that forgot its ids merges with late events, and splits, as if the ids were there.
    #[test]
    fn forgotten_ids() {
        let day = 20_002;
        for seed in 1..30u64 {
            let evs = gen(seed, 40 + seed as usize * 30, 1 + seed * 2, day);
            let half = FULL_HI / 2;
            let ranges = if seed % 2 == 0 { alloc::vec![(0, FULL_HI)] } else { alloc::vec![(0, half), (half as u32, FULL_HI)] };
            let full = day::build(b"s", day, &evs).unwrap();
            let mut objs = Vec::new();
            for (lo, hi) in ranges {
                let d = merge(b"s", day, &[&full], lo, hi).unwrap();
                if d.n == 0 {
                    continue;
                }
                let old = seg::encode(&d, Some(&rollup::build(&d)), 1, lo, hi, crate::codec::LZ4);
                let new = seg::forget(&old.obj).unwrap();
                assert_eq!(new.meta, old.meta);
                assert!(new.obj.len() + 10 * d.nusers as usize <= old.obj.len() + 8);
                let (a, b) = (seg::split(&old.obj).unwrap(), seg::split(&new.obj).unwrap());
                (0..seg::NCH).for_each(|c| assert!(c == day::C_USER_IDS || a[c] == b[c]));
                assert!(seg::is_forgotten(b[day::C_USER_IDS].unwrap().len() as u32) && !seg::is_forgotten(a[day::C_USER_IDS].unwrap().len() as u32));
                assert!(seg::forget(&seg::encode(&d, None, 1, lo, hi, 1).obj).is_err()); // only finished days
                objs.push(new.obj);
            }
            let raws: Vec<_> = objs.iter().map(|o| seg::inflate(&seg::split(o).unwrap()).unwrap()).collect();
            let days: Vec<Day> = raws.iter().map(|r| day::decode(&seg::cols_of(r)).unwrap()).collect();
            // late events of new visitors
            let mut late = gen(seed + 1000, 60, 7, day);
            late.iter_mut().for_each(|e| e.user[15] = 200);
            let part = day::build(b"s", day, &late).unwrap();
            let mut all = evs.clone();
            all.extend_from_slice(&late);
            let want = day::build(b"s", day, &all).unwrap();
            let ins: Vec<&Day> = days.iter().chain([&part]).collect();
            let got = merge(b"s", day, &ins, 0, FULL_HI).unwrap();
            assert_eq!((got.n, got.nusers, got.nsess), (want.n, want.nusers, want.nsess));
            assert_eq!(rollup::encode(&rollup::build(&got)).blob, rollup::encode(&rollup::build(&want)).blob, "seed {seed}");
            let cut: Vec<_> = (0..5).map(|j| merge(b"s", day, &ins, (j * FULL_HI / 5) as u32, (j + 1) * FULL_HI / 5).unwrap()).collect();
            assert_eq!(cut.iter().map(|d| d.nusers).sum::<u32>(), want.nusers);
            assert_eq!(rollup::encode(&rollup::sum(&cut.iter().map(rollup::build).collect::<Vec<_>>()).unwrap()).blob, rollup::encode(&rollup::build(&want)).blob);
            // the first 8 bytes tell all visitors apart, and other days' too
            let mut ids: Vec<_> = days.iter().flat_map(|d| (0..d.nusers as usize).map(|u| d.user_id(u)[..8].to_vec())).collect();
            let n = ids.len();
            ids.sort();
            ids.dedup();
            assert_eq!(ids.len(), n);
            assert!(ids.iter().all(|i| i[4..] == (day as u32).to_be_bytes()));
        }
    }

    #[test]
    fn segment_roundtrip() {
        let day = 20_001;
        let evs = gen(7, 700, 40, day);
        let d = day::build(b"s", day, &evs).unwrap();
        let r = rollup::build(&d);
        for codec in [crate::codec::RAW, crate::codec::LZ4] {
            let e = seg::encode(&d, Some(&r), 1, 0, FULL_HI, codec);
            let st = seg::split(&e.obj).unwrap();
            assert_eq!(seg::get_meta(&crate::codec::get(st[seg::META].unwrap()).unwrap()).unwrap(), e.meta);
            let raw = seg::inflate(&st).unwrap();
            let back = day::decode(&seg::cols_of(&raw)).unwrap();
            assert_eq!(enc(&back), enc(&d));
            let mut ru = rollup::Rollup::default();
            seg::decode_rollup(&raw, &mut ru).unwrap();
            assert_eq!(rollup::encode(&ru).blob, rollup::encode(&r).blob);
            // unsealed: no sections
            let e2 = seg::encode(&d, None, 0, 0, FULL_HI, codec);
            assert!(seg::split(&e2.obj).unwrap()[seg::sec(0)].is_none());
            // fuzz: flipped bytes never panic
            let mut x = 99u64;
            for _ in 0..300 {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let mut f = e.obj.clone();
                let i = (x as usize) % f.len();
                f[i] ^= (x >> 20) as u8 | 1;
                if let Ok(st) = seg::split(&f) {
                    if let Ok(raw) = seg::inflate(&st) {
                        let _ = day::decode(&seg::cols_of(&raw));
                        let mut ru = rollup::Rollup::default();
                        let _ = seg::decode_rollup(&raw, &mut ru);
                    }
                }
            }
        }
    }
}
