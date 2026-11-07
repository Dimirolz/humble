//! hstore: a Rust port of the Go v3 lean analytics store (spikes/go-columnar-v3/store).
//!
//! Same on-disk format (log segments, part files v3, rollups, MANIFEST), same algorithms
//! (streaming blocks, bit-packed codes, selection vectors, per-day rollups, day-at-a-time rebuild).
//! Module names follow the Go files they port.

pub mod analysis;
pub mod canon;
pub mod enc;
pub mod error;
pub mod event;
pub mod fs;
pub mod index;
pub mod json;
pub mod log;
pub mod mem;
pub mod part;
pub mod query;
pub mod rebuild;
pub mod rollup;
pub mod scan;
pub mod stitch;
pub mod store;
pub mod tz;
pub mod varint;
pub mod view;

pub use analysis::{FunnelQuery, FunnelStep, RetentionCell, RetentionQuery};
pub use enc::Codec;
pub use error::{Error, Result};
pub use event::{day_of, Event, Tombstone, DIM_NAMES, NUM_DIMS, TYPE_CUSTOM, TYPE_PAGEVIEW, Uuid};
pub use query::{previous_range, Filter, Query, Row, M_ALL, M_EVENTS, M_PAGEVIEWS, M_SESSIONS, M_VISITORS};
pub use store::{Options, Stats, Store};

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU8, AtomicUsize, Ordering};

/// Process-wide knobs, the Go package variables of the same names.
pub mod config {
    use super::*;
    pub static BLOCK_ROWS: AtomicUsize = AtomicUsize::new(1 << 16);
    pub static DEFAULT_CODEC: AtomicU8 = AtomicU8::new(1); // CodecPacked
    pub static REBUILD_BUFFER_BYTES: AtomicUsize = AtomicUsize::new(32 << 20);
    pub static REBUILD_INFLIGHT_BYTES: AtomicUsize = AtomicUsize::new(64 << 20);
    pub static USE_ROLLUPS: AtomicBool = AtomicBool::new(true);
    pub static ROLLUP_HITS: AtomicI64 = AtomicI64::new(0);

    pub fn block_rows() -> usize {
        BLOCK_ROWS.load(Ordering::Relaxed)
    }
    pub fn default_codec() -> crate::enc::Codec {
        crate::enc::Codec::from_u8(DEFAULT_CODEC.load(Ordering::Relaxed))
    }
    pub fn set_codec(c: crate::enc::Codec) {
        DEFAULT_CODEC.store(c as u8, Ordering::Relaxed)
    }
    pub fn rebuild_buffer_bytes() -> usize {
        REBUILD_BUFFER_BYTES.load(Ordering::Relaxed)
    }
    pub fn rebuild_inflight_bytes() -> usize {
        REBUILD_INFLIGHT_BYTES.load(Ordering::Relaxed)
    }
    pub fn use_rollups() -> bool {
        USE_ROLLUPS.load(Ordering::Relaxed)
    }
    pub fn rollup_hits() -> i64 {
        ROLLUP_HITS.load(Ordering::Relaxed)
    }
    /// Reads the same environment knobs as Go's hstore (HSTORE_CODEC, HSTORE_BLOCK, ...).
    pub fn from_env() {
        match std::env::var("HSTORE_CODEC").as_deref() {
            Ok("fixed") => set_codec(crate::enc::Codec::FixedZstd),
            Ok("packed") => set_codec(crate::enc::Codec::Packed),
            Ok("packedzstd") => set_codec(crate::enc::Codec::PackedZstd),
            _ => {}
        }
        if let Some(v) = std::env::var("HSTORE_REBUILD_BUF_MB").ok().and_then(|v| v.parse::<usize>().ok()) {
            REBUILD_BUFFER_BYTES.store(v << 20, Ordering::Relaxed);
        }
        if let Some(v) = std::env::var("HSTORE_REBUILD_INFLIGHT_MB").ok().and_then(|v| v.parse::<usize>().ok()) {
            REBUILD_INFLIGHT_BYTES.store(v << 20, Ordering::Relaxed);
        }
        if let Some(v) = std::env::var("HSTORE_BLOCK").ok().and_then(|v| v.parse::<usize>().ok()) {
            BLOCK_ROWS.store(v, Ordering::Relaxed);
        }
    }
}

/// Runs fn(i) for i in 0..n on up to 4 workers (Go's parallelFor). The worker count follows
/// HSTORE_THREADS through rayon's pool size.
pub fn parallel_for<F: Fn(usize) + Sync + Send>(n: usize, f: F) {
    if n <= 1 {
        for i in 0..n {
            f(i);
        }
        return;
    }
    use rayon::prelude::*;
    pool().install(|| (0..n).into_par_iter().with_max_len(1).for_each(|i| f(i)));
}

static POOL: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();

/// The query worker pool: 4 threads like Go's parallelFor, or HSTORE_THREADS.
pub fn pool() -> &'static rayon::ThreadPool {
    POOL.get_or_init(|| {
        let n = std::env::var("HSTORE_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(4);
        rayon::ThreadPoolBuilder::new().num_threads(n).thread_name(|i| format!("hstore-q{i}")).build().unwrap()
    })
}
