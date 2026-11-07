//! Power loss and I/O errors on the in-memory crash filesystem (Go: powerloss_test.go).

mod common;

use common::*;
use hstore::config::{REBUILD_BUFFER_BYTES, REBUILD_INFLIGHT_BYTES};
use hstore::event::*;
use hstore::store::rebuild_digests;
use hstore::{Event, Options, Store};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// What must survive.
#[derive(Default)]
struct Ledger {
    acked: HashMap<u64, String>, // id -> site, must be present
    gone: HashMap<u64, bool>,
    unsure: HashMap<String, Vec<u64>>, // site -> events of an unacknowledged delete
}

fn pl_event(id: u64, site: &str) -> Event {
    let mut r = Rng::new(id, 3);
    let mut e = Event { site: site.into(), ts: DAY2025 + r.i64_n(4 * DAY_US), ..Default::default() };
    e.user[0] = r.int_n(8) as u8;
    e.strs[DIM_PATH] = format!("/e/{id}");
    e
}

fn env_iters(def: usize) -> usize {
    std::env::var("POWERLOSS_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or(def)
}

fn opts(fs: &Arc<CrashFs>) -> Options {
    Options { fs: Some(fs_ref(fs)), segment_bytes: 2 << 10, ..Default::default() }
}

fn pl_verify(fs: &Arc<CrashFs>, dir: &str, l: &mut Ledger, tag: &str) -> Arc<Store> {
    let s = Store::open(dir, opts(fs)).unwrap_or_else(|e| panic!("{tag}: open: {e}"));
    // Self-healing must not hide an ordering bug: every file the manifest names has to be durable.
    assert!(!s.stats().rebuilt_on_open, "{tag}: derived files were lost: the manifest became durable before them");
    let mut count: HashMap<u64, usize> = HashMap::new();
    s.scan("", &mut |e| {
        let id: u64 = e.strs[DIM_PATH].trim_start_matches("/e/").parse().map_err(|_| hstore::Error::msg("foreign path"))?;
        *count.entry(id).or_default() += 1;
        if pl_event(id, &e.site) != e {
            return Err(hstore::Error::msg(format!("event {id} changed: {e:?}")));
        }
        Ok(())
    })
    .unwrap_or_else(|e| panic!("{tag}: scan: {e}"));
    for (id, n) in &count {
        assert_eq!(*n, 1, "{tag}: event {id} present {n} times");
        assert!(!l.gone.contains_key(id), "{tag}: deleted event {id} came back");
    }
    for (site, ids) in std::mem::take(&mut l.unsure) {
        let have: usize = ids.iter().map(|id| count.get(id).copied().unwrap_or(0)).sum();
        assert!(have == 0 || have == ids.len(), "{tag}: unacknowledged delete of {site} applied partially: {have} of {}", ids.len());
        if have == 0 {
            for id in ids {
                l.gone.insert(id, true);
                l.acked.remove(&id);
            }
        }
    }
    for id in l.acked.keys() {
        assert_eq!(count.get(id).copied().unwrap_or(0), 1, "{tag}: acknowledged event {id} lost");
    }
    let leftovers = fs_ref(fs).read_dir(&s.tmp_dir()).unwrap_or_default();
    assert!(leftovers.is_empty(), "{tag}: rebuild leftovers after Open: {leftovers:?}");
    s.compact().unwrap_or_else(|e| panic!("{tag}: compact: {e}"));
    let (got, w) = s.part_digests().unwrap_or_else(|e| panic!("{tag}: {e}"));
    let (want, _) = rebuild_digests(Some(fs_ref(fs)), dir, w).unwrap_or_else(|e| panic!("{tag}: rebuild digests: {e}"));
    assert_eq!(got, want, "{tag}: derived files differ from a fresh rebuild");
    s
}

/// Runs operations until the filesystem dies or the budget ends.
fn pl_workload(s: &Store, r: &mut Rng, l: &mut Ledger, next: &mut u64, steps: usize) {
    for _ in 0..steps {
        let x = r.int_n(12);
        if x < 7 {
            let site = ["a", "b"][r.int_n(2)];
            let n = 1 + r.int_n(30);
            let mut evs = Vec::with_capacity(n);
            let mut ids = Vec::with_capacity(n);
            for _ in 0..n {
                *next += 1;
                ids.push(*next);
                evs.push(pl_event(*next, site));
            }
            if s.append(evs).is_err() {
                return;
            }
            for id in ids {
                l.acked.insert(id, site.into());
            }
        } else if x < 9 {
            if s.compact().is_err() {
                return;
            }
        } else if x == 9 {
            let ids: Vec<u64> = l.acked.iter().filter(|(_, st)| *st == "b").map(|(id, _)| *id).collect();
            l.unsure.insert("b".into(), ids.clone());
            if s.delete_site("b").is_err() {
                return;
            }
            for id in ids {
                l.gone.insert(id, true);
                l.acked.remove(&id);
            }
            l.unsure.remove("b");
        } else if x == 10 {
            if s.gc_log().is_err() {
                return;
            }
        } else if s.rebuild().is_err() {
            return;
        }
    }
}

// The two tests share process-wide knobs (rebuild buffers): run them one at a time.
static SERIAL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Random workload, power cut after a random number of filesystem operations, reboot into what the
/// disk holds, verify. Unlike kill -9 this drops unsynced data and directory entries.
#[test]
fn power_loss() {
    let _g = SERIAL.lock();
    let iters = env_iters(200); // Go: 400 (POWERLOSS_ITERS=400 for the full count)
    let seed0: u64 = std::env::var("POWERLOSS_SEED").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    let mut cuts = 0;
    for it in 0..iters {
        let seed = seed0 + it as u64;
        let mut r = Rng::new(seed, 5);
        let mut fs = CrashFs::new(seed);
        // Day-at-a-time rebuild: often spilling, sometimes with one day in flight.
        REBUILD_BUFFER_BYTES.store([256, 4 << 10, 32 << 20][it % 3], Ordering::Relaxed);
        REBUILD_INFLIGHT_BYTES.store([1, 64 << 20][it % 2], Ordering::Relaxed);
        let mut l = Ledger::default();
        let mut next = 0u64;
        let dir = "/db";
        let _ = fs_ref(&fs).mkdir_all(dir);
        // several power cuts on the same disk
        for cut in 0..5 {
            let tag = format!("seed {seed} cut {cut}");
            fs.set_ops_left(1 + r.int_n(400) as i64);
            if let Ok(s) = Store::open(dir, opts(&fs)) {
                pl_workload(&s, &mut r, &mut l, &mut next, 40);
                fs.crash_now();
                s.close(); // whatever it does now cannot reach the disk
            }
            fs = fs.reboot();
            let s = pl_verify(&fs, dir, &mut l, &tag);
            s.close();
            fs = fs.reboot();
            cuts += 1;
        }
    }
    REBUILD_BUFFER_BYTES.store(32 << 20, Ordering::Relaxed);
    REBUILD_INFLIGHT_BYTES.store(64 << 20, Ordering::Relaxed);
    eprintln!("power_loss: {iters} seeds, {cuts} power cuts verified");
}

/// An I/O error at any point may fail the operation, must never ack falsely, and after a restart
/// the state must be consistent. A failed WAL fsync stops the store (no retry after fsyncgate).
#[test]
fn io_errors() {
    let _g = SERIAL.lock();
    let iters = env_iters(300);
    for it in 0..iters {
        let seed = it as u64 + 1;
        let mut r = Rng::new(seed, 8);
        let mut fs = CrashFs::new(seed);
        let mut l = Ledger::default();
        let mut next = 0u64;
        let dir = "/db";
        let _ = fs_ref(&fs).mkdir_all(dir);
        fs.set_eio_left(1 + r.int_n(400) as i64);
        if let Ok(s) = Store::open(dir, opts(&fs)) {
            pl_workload(&s, &mut r, &mut l, &mut next, 40);
            s.close();
        }
        fs.set_eio_left(-1);
        fs = fs.reboot();
        let s = pl_verify(&fs, dir, &mut l, &format!("eio seed {seed}"));
        s.close();
    }
    eprintln!("io_errors: {iters} seeds verified");
}
