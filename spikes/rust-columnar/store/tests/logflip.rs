//! Bit flips and torn tails in the log, on the real filesystem (Go: logflip_test.go).

mod common;

use common::*;
use hstore::event::KIND_MARK;
use hstore::log::{SEG_HEADER_SIZE, SEG_TRAILER_SIZE};
use hstore::{Options, Query, Store, M_ALL};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> TempDir {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let p = std::env::temp_dir().join(format!("hstore-logflip-{}-{tag}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        TempDir(p)
    }
    fn s(&self) -> &str {
        self.0.to_str().unwrap()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn open(dir: &str, o: Options) -> Arc<Store> {
    Store::open(dir, o).unwrap()
}

fn log_files(dir: &str) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    for e in std::fs::read_dir(Path::new(dir).join("log")).unwrap() {
        let e = e.unwrap();
        out.insert(e.file_name().to_string_lossy().into_owned(), std::fs::read(e.path()).unwrap());
    }
    out
}

fn flip_at(path: &Path, off: usize) {
    let mut b = std::fs::read(path).unwrap();
    b[off] ^= 0x10;
    std::fs::write(path, b).unwrap();
}

fn segs(dir: &str, suffix: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(Path::new(dir).join("log"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.to_string_lossy().ends_with(suffix))
        .collect();
    v.sort();
    v
}

fn active_segment(dir: &str) -> PathBuf {
    segs(dir, ".seg").pop().expect("no active segment")
}

fn size(p: &Path) -> usize {
    std::fs::metadata(p).unwrap().len() as usize
}

fn count_rows(s: &Store) -> i64 {
    let rows = s.query(&Query { site: "a".into(), from: DAY2025 - DAY_US, to: DAY2025 + 2 * DAY_US, metrics: M_ALL, ..Default::default() }).unwrap();
    rows[0].pageviews + rows[0].events
}

const DAY_US: i64 = hstore::event::DAY_US;

fn raw(segment_bytes: i64) -> Options {
    Options { no_compress_log: true, segment_bytes, ..Default::default() }
}

/// A bit flip in the middle of the active segment, in events that are not in any part yet, is not a
/// torn tail: later batches prove the data was acknowledged. Open refuses, and changes nothing.
#[test]
fn bit_flip_active_segment_uncompacted() {
    let d = TempDir::new("uncompacted");
    let s = open(d.s(), raw(1 << 30));
    let mut r = Rng::new(5, 8);
    for _ in 0..10 {
        s.append(tiny_events(&mut r, 50, "a", DAY2025)).unwrap();
    }
    let want = count_rows(&s);
    s.close();
    drop(s);
    let seg = active_segment(d.s());
    let clean = log_files(d.s());
    let saved = std::fs::read(&seg).unwrap();
    flip_at(&seg, size(&seg) / 3);
    let before = log_files(d.s());
    match Store::open(d.s(), raw(0)) {
        Err(e) if e.is_corrupt() => {}
        Err(e) => panic!("flip in acknowledged events: Open returned {e}"),
        Ok(_) => panic!("flip in acknowledged events: Open succeeded"),
    }
    assert!(before == log_files(d.s()), "refusing Open changed the log");
    // Undo the flip: nothing was lost.
    std::fs::write(&seg, saved).unwrap();
    assert!(clean == log_files(d.s()), "restore failed");
    let s = open(d.s(), raw(0));
    assert_eq!(count_rows(&s), want, "after restoring");
    s.close();
}

/// The final batch before a clean shutdown is protected by the mark Close writes.
#[test]
fn bit_flip_final_batch_after_clean_close() {
    let d = TempDir::new("final");
    let s = open(d.s(), raw(1 << 30));
    let mut r = Rng::new(5, 9);
    s.append(tiny_events(&mut r, 50, "a", DAY2025)).unwrap();
    s.close();
    drop(s);
    let seg = active_segment(d.s());
    flip_at(&seg, size(&seg) - 200);
    let before = log_files(d.s());
    match Store::open(d.s(), raw(0)) {
        Err(e) if e.is_corrupt() => {}
        Err(e) => panic!("flip in the final batch: Open returned {e}"),
        Ok(_) => panic!("flip in the final batch: Open succeeded"),
    }
    assert!(before == log_files(d.s()), "refusing Open changed the log");
}

/// A flip in events already in parts: Open refuses, and must decide before touching the log.
#[test]
fn bit_flip_active_segment_compacted() {
    let d = TempDir::new("compacted");
    let s = open(d.s(), raw(1 << 30));
    let mut r = Rng::new(5, 10);
    // One batch, so that no mark proves anything: only the watermark tells.
    s.append(tiny_events(&mut r, 200, "a", DAY2025)).unwrap();
    s.compact().unwrap();
    s.close();
    drop(s);
    let seg = active_segment(d.s());
    // Cut the mark Close wrote, which would be proof by itself: only the watermark tells now.
    let b = std::fs::read(&seg).unwrap();
    let body = &b[SEG_HEADER_SIZE..];
    let mut last_frame = 0;
    let mut off = 0;
    while off < body.len() {
        last_frame = off;
        off += 8 + u32::from_le_bytes(body[off..off + 4].try_into().unwrap()) as usize;
    }
    assert_eq!(body[last_frame + 8], KIND_MARK, "expected the log to end in a mark");
    let f = std::fs::OpenOptions::new().write(true).open(&seg).unwrap();
    f.set_len((SEG_HEADER_SIZE + last_frame) as u64).unwrap();
    drop(f);
    flip_at(&seg, SEG_HEADER_SIZE + last_frame / 2);
    let before = log_files(d.s());
    match Store::open(d.s(), raw(0)) {
        Err(e) if e.is_corrupt() => {}
        Err(e) => panic!("flip below the watermark: Open returned {e}"),
        Ok(_) => panic!("flip below the watermark: Open succeeded"),
    }
    assert!(before == log_files(d.s()), "refusing Open changed the log");
    for name in before.keys() {
        assert!(!name.contains(".torn"), "unexpected {name}");
    }
}

/// A real torn tail still opens: it is cut, kept aside, and counted.
#[test]
fn torn_tail_still_recovers() {
    let d = TempDir::new("torn");
    let s = open(d.s(), raw(1 << 30));
    let mut r = Rng::new(5, 11);
    for _ in 0..3 {
        s.append(tiny_events(&mut r, 50, "a", DAY2025)).unwrap();
    }
    s.close();
    drop(s);
    let seg = active_segment(d.s());
    let f = std::fs::OpenOptions::new().write(true).open(&seg).unwrap();
    f.set_len((size(&seg) - 30) as u64).unwrap(); // cuts Close's mark and a bit of the batch
    drop(f);
    let s = open(d.s(), raw(0));
    assert!(s.stats().torn_bytes > 0, "nothing was cut");
    let name = seg.file_name().unwrap().to_string_lossy().into_owned();
    let torn: Vec<_> = log_files(d.s()).into_keys().filter(|n| n.starts_with(&format!("{name}.torn-"))).collect();
    assert_eq!(torn.len(), 1, "torn files: {torn:?}");
    s.close();
}

/// Sealed compressed segments covered by parts are skipped at startup. The scrub finds damage in
/// them by checksum alone, and Open and queries keep working.
fn build_sealed() -> (TempDir, PathBuf) {
    let d = TempDir::new("sealed");
    let s = open(d.s(), Options { segment_bytes: 1 << 10, ..Default::default() });
    let mut r = Rng::new(5, 12);
    for _ in 0..10 {
        s.append(tiny_events(&mut r, 50, "a", DAY2025)).unwrap();
    }
    s.compact().unwrap();
    s.scrub_log().expect("clean log");
    s.close();
    drop(s);
    let z = segs(d.s(), ".zst");
    assert!(z.len() >= 2, "want compressed segments, have {z:?}");
    let first = z[0].clone();
    (d, first)
}

#[test]
fn scrub_finds_flip_in_sealed_segment_trailer() {
    let (d, seg) = build_sealed();
    flip_at(&seg, size(&seg) / 2);
    let s = open(d.s(), Options { scrub_on_open: true, ..Default::default() });
    let t0 = Instant::now();
    let health = loop {
        if let Some(e) = s.log_health() {
            break Some(e);
        }
        if t0.elapsed() > Duration::from_secs(20) {
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    assert!(matches!(&health, Some(e) if e.is_corrupt()), "LogHealth after Open: {health:?}");
    assert!(count_rows(&s) != 0, "queries must keep working");
    match s.scrub_log() {
        Err(e) if e.is_corrupt() => {}
        r => panic!("ScrubLog: {r:?}"),
    }
    s.close();
}

#[test]
fn scrub_finds_flip_in_trailer_checksum() {
    let (d, seg) = build_sealed();
    flip_at(&seg, size(&seg) - 2); // the stored checksum
    let s = open(d.s(), Options::default());
    match s.scrub_log() {
        Err(e) if e.is_corrupt() => {}
        r => panic!("ScrubLog: {r:?}"),
    }
    s.close();
}

#[test]
fn scrub_segment_without_trailer_as_written_by_v2() {
    let (d, seg) = build_sealed();
    let b = std::fs::read(&seg).unwrap();
    std::fs::write(&seg, &b[..b.len() - SEG_TRAILER_SIZE]).unwrap();
    let s = open(d.s(), Options::default());
    s.scrub_log().expect("intact old segment");
    s.close();
    drop(s);
    flip_at(&seg, (b.len() - SEG_TRAILER_SIZE) / 2);
    let s = open(d.s(), Options::default());
    match s.scrub_log() {
        Err(e) if e.is_corrupt() => {}
        r => panic!("ScrubLog: {r:?}"),
    }
    s.close();
}
