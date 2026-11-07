//! Ports of the Go unit tests that cover checks no other Rust test reached (found by the mutation
//! matrix: no-part-crc-v3, dst-first-offset, spill-size-unchecked, gc-no-trailer). Go:
//! store_test.go TestCorruptPartIsDetectedAndRepaired, escape_test.go.

mod common;

use common::*;
use hstore::config::{REBUILD_BUFFER_BYTES, REBUILD_INFLIGHT_BYTES};
use hstore::event::*;
use hstore::fs::{os_fs, File, Fs, FsRef, OsFs};
use hstore::{Event, Options, Query, Store, M_PAGEVIEWS};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const HOUR_US: i64 = 3_600_000_000;

fn tmpdir(tag: &str) -> String {
    let d = std::env::temp_dir().join(format!("hstore-escape-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d.to_string_lossy().into_owned()
}

fn glob(dir: &str, suffix: &str) -> Vec<String> {
    let mut out = vec![];
    let mut stack = vec![std::path::PathBuf::from(dir)];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.to_string_lossy().ends_with(suffix) {
                out.push(p.to_string_lossy().into_owned());
            }
        }
    }
    out.sort();
    out
}

fn ev(site: &str, ts: i64, user: u8, path: &str) -> Event {
    let mut e = Event { site: site.into(), ts, ..Default::default() };
    e.user[0] = user;
    e.strs[DIM_PATH] = path.into();
    e
}

#[test]
fn corrupt_part_is_detected_and_repaired() {
    let dir = tmpdir("corrupt");
    let s = Store::open(&dir, Options::default()).unwrap();
    let mut r = Rng::new(5, 6);
    s.append(tiny_events(&mut r, 2000, "a", DAY2025)).unwrap();
    s.compact().unwrap();
    let q = Query { site: "a".into(), from: DAY2025, to: DAY2025 + 4 * DAY_US, ..Default::default() };
    let want = s.query(&q).unwrap();
    s.close();
    drop(s);
    let parts = glob(&format!("{dir}/parts"), ".col");
    assert!(!parts.is_empty(), "no parts");
    let mut b = std::fs::read(&parts[0]).unwrap();
    let n = b.len();
    b[n - 20] ^= 0x40;
    std::fs::write(&parts[0], &b).unwrap();
    let s = Store::open(&dir, Options::default()).unwrap();
    let err = match s.query(&q) {
        Err(e) if e.is_part_corrupt() => e,
        // the flipped section may be one this query does not read; force them all
        _ => s.scan("a", &mut |_| Ok(())).expect_err("expected a part-corrupt error, got Ok"),
    };
    assert!(err.is_part_corrupt(), "expected ErrPartCorrupt, got {err}");
    s.repair().unwrap();
    assert_eq!(s.query(&q).unwrap(), want, "after repair");
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Hourly buckets on a UTC day with a DST change: the offset changes inside the day.
#[test]
fn hour_buckets_across_dst() {
    for (tz, day) in [
        ("Europe/Berlin", "2025-03-30"),
        ("America/New_York", "2025-03-09"),
        ("America/New_York", "2025-11-02"),
        ("Australia/Lord_Howe", "2025-04-05"),
    ] {
        let loc = hstore::tz::load(tz).unwrap();
        let p: Vec<i64> = day.split('-').map(|x| x.parse().unwrap()).collect();
        let from = hstore::tz::days_from_civil(p[0], p[1], p[2]) * DAY_US - DAY_US;
        let dir = tmpdir(&format!("dst-{}", tz.replace('/', "_")));
        let s = Store::open(&dir, Options::default()).unwrap();
        let mut evs = vec![];
        let mut want = BTreeMap::new();
        let mut ts = from;
        while ts < from + 3 * DAY_US {
            evs.push(ev("a", ts, (ts / DAY_US) as u8, "/"));
            let lt = ts + loc.offset_us(ts);
            *want.entry(lt.div_euclid(HOUR_US) * HOUR_US).or_insert(0i64) += 1;
            ts += 20 * 60_000_000;
        }
        s.append(evs).unwrap();
        for round in 0..2 {
            let q = Query {
                site: "a".into(),
                from,
                to: from + 3 * DAY_US,
                tz: tz.into(),
                group_by: "time:hour".into(),
                metrics: M_PAGEVIEWS,
                ..Default::default()
            };
            let got: BTreeMap<i64, i64> = s.query(&q).unwrap().into_iter().map(|r| (r.bucket, r.pageviews)).collect();
            assert_eq!(got, want, "{tz} {day} round {round}: {} buckets, want {}", got.len(), want.len());
            s.compact().unwrap();
        }
        s.close();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Returns spill files without their last frame, as a lost write would leave them.
struct ShortSpillFs {
    inner: FsRef,
    hit: AtomicUsize,
}

impl Fs for ShortSpillFs {
    fn mkdir_all(&self, p: &str) -> hstore::Result<()> {
        self.inner.mkdir_all(p)
    }
    fn create(&self, p: &str) -> hstore::Result<Box<dyn File>> {
        self.inner.create(p)
    }
    fn open_append(&self, p: &str) -> hstore::Result<Box<dyn File>> {
        self.inner.open_append(p)
    }
    fn open(&self, p: &str) -> hstore::Result<Box<dyn File>> {
        self.inner.open(p)
    }
    fn read_file(&self, p: &str) -> hstore::Result<Vec<u8>> {
        let mut b = self.inner.read_file(p)?;
        if !p.ends_with(".spill") {
            return Ok(b);
        }
        let mut n = 0; // keep whole frames only, so the frame parser alone sees nothing wrong
        while n + 4 <= b.len() {
            let m = 4 + u32::from_le_bytes(b[n..n + 4].try_into().unwrap()) as usize;
            if n + m >= b.len() {
                break;
            }
            n += m;
        }
        self.hit.fetch_add(1, Ordering::Relaxed);
        b.truncate(n);
        Ok(b)
    }
    fn rename(&self, from: &str, to: &str) -> hstore::Result<()> {
        self.inner.rename(from, to)
    }
    fn remove(&self, p: &str) -> hstore::Result<()> {
        self.inner.remove(p)
    }
    fn read_dir(&self, p: &str) -> hstore::Result<Vec<String>> {
        self.inner.read_dir(p)
    }
    fn sync_dir(&self, p: &str) -> hstore::Result<()> {
        self.inner.sync_dir(p)
    }
}

#[test]
fn rebuild_refuses_short_spill_file() {
    REBUILD_BUFFER_BYTES.store(1 << 10, Ordering::Relaxed);
    REBUILD_INFLIGHT_BYTES.store(1, Ordering::Relaxed);
    let dir = tmpdir("spill");
    let fs = Arc::new(ShortSpillFs { inner: os_fs(), hit: AtomicUsize::new(0) });
    let s = Store::open(&dir, Options { fs: Some(fs.clone()), segment_bytes: 16 << 10, ..Default::default() }).unwrap();
    let mut r = Rng::new(9, 9);
    for i in 0..10 {
        s.append(tiny_events(&mut r, 200, "a", DAY2025 + (i % 3) * DAY_US)).unwrap();
    }
    s.compact().unwrap();
    let res = s.rebuild();
    REBUILD_BUFFER_BYTES.store(32 << 20, Ordering::Relaxed);
    REBUILD_INFLIGHT_BYTES.store(64 << 20, Ordering::Relaxed);
    assert!(fs.hit.load(Ordering::Relaxed) > 0, "no spill file was read: the test does not reach the check");
    match res {
        Err(e) if e.is_corrupt() => {}
        other => panic!("rebuild over a short spill file: {other:?}, want ErrCorrupt"),
    }
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Log GC rewrites compressed segments; they must keep the checksum trailer.
#[test]
fn log_gc_keeps_trailers() {
    let dir = tmpdir("gc");
    let s = Store::open(&dir, Options { segment_bytes: 4 << 10, ..Default::default() }).unwrap();
    let mut r = Rng::new(4, 4);
    for i in 0..20 {
        for site in ["doomed", "keep"] {
            s.append(tiny_events(&mut r, 40, site, DAY2025)).unwrap();
        }
        if i % 6 == 0 {
            s.compact().unwrap();
        }
    }
    s.compact().unwrap();
    let before: BTreeMap<String, u64> =
        glob(&format!("{dir}/log"), ".zst").into_iter().map(|p| (p.clone(), std::fs::metadata(&p).unwrap().len())).collect();
    s.delete_site("doomed").unwrap();
    s.gc_log().unwrap();
    let mut rewritten = 0;
    for p in glob(&format!("{dir}/log"), ".zst") {
        if before.get(&p) != Some(&std::fs::metadata(&p).unwrap().len()) {
            rewritten += 1;
        }
        let ok = hstore::log::scrub_trailer(&OsFs, &p);
        assert!(matches!(ok, Ok(true)), "{p} after log GC: trailer {ok:?}");
    }
    assert!(rewritten > 0, "log GC rewrote no compressed segment: the test does not reach it");
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}

/// A prop group with a filter decodes only the selected rows; remapping the others reads stale
/// codes from the pooled buffer of the previous view (Go: TestPropGroupWithSparseFilter).
#[test]
fn prop_group_with_sparse_filter() {
    let dir = tmpdir("propsparse");
    let s = Store::open(&dir, Options::default()).unwrap();
    let mut evs = vec![];
    for day in 0..2i64 {
        for i in 0..4000i64 {
            let mut e = Event { site: "a".into(), typ: hstore::TYPE_PAGEVIEW, ts: DAY2025 + day * DAY_US + i * 1000, ..Default::default() };
            e.user[0] = i as u8;
            e.user[1] = (i >> 8) as u8;
            e.strs[DIM_PATH] = if i % 100 == day * 50 { "/rare".into() } else { "/common".into() };
            e.strs[DIM_PROPS] =
                if day == 0 { format!(r#"{{"plan":"p{}"}}"#, i % 1000) } else { format!(r#"{{"plan":"q{}"}}"#, i % 3) };
            evs.push(e);
        }
    }
    s.append(evs).unwrap();
    s.compact().unwrap();
    let q = Query {
        site: "a".into(),
        from: DAY2025,
        to: DAY2025 + 2 * DAY_US,
        group_by: "prop:plan".into(),
        metrics: M_PAGEVIEWS,
        filters: vec![hstore::Filter { dim: "path".into(), op: "eq".into(), values: Some(vec!["/rare".into()]) }],
        ..Default::default()
    };
    let all = Query { filters: vec![], ..q.clone() };
    let c_all = hstore::query::compile(all).unwrap();
    let cq = hstore::query::compile(q.clone()).unwrap();
    let (_sn, views) = s.snapshot_read("a").unwrap();
    assert_eq!(views.len(), 2);
    let st = s.stitch_for("a", &views).unwrap();
    // One thread, in this order: the pooled buffer goes from day 0 to day 1.
    for _ in 0..30 {
        hstore::scan::scan_view(&c_all, &views[0], Some(&st), None).unwrap();
        hstore::scan::scan_view(&cq, &views[1], Some(&st), None).unwrap();
    }
    let n: i64 = s.query(&q).unwrap().iter().map(|r| r.pageviews).sum();
    assert_eq!(n, 80);
    drop(views);
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}
