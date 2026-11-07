//! rstore: the Rust store's command line, mirroring Go's cmd/hstore (same commands, flags, env knobs
//! and metric names) plus `serve` (JSON lines for the harness) and `crashworker`.

#[cfg(feature = "jemalloc")]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

#[cfg(all(feature = "mimalloc", not(feature = "countalloc"), not(feature = "jemalloc")))]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Allocation accounting for `bench-allocs` (a separate build: the counters cost a few atomics per
/// allocation). Counts calls and bytes, and tracks live and peak-live heap bytes.
#[cfg(feature = "countalloc")]
pub mod counting {
    use std::alloc::{GlobalAlloc, Layout};
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
    pub static ALLOCS: AtomicU64 = AtomicU64::new(0);
    pub static BYTES: AtomicU64 = AtomicU64::new(0);
    pub static LIVE: AtomicU64 = AtomicU64::new(0);
    pub static PEAK: AtomicU64 = AtomicU64::new(0);
    pub struct Counting;
    fn add(n: usize) {
        ALLOCS.fetch_add(1, Relaxed);
        BYTES.fetch_add(n as u64, Relaxed);
        let l = LIVE.fetch_add(n as u64, Relaxed) + n as u64;
        PEAK.fetch_max(l, Relaxed);
    }
    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            add(l.size());
            mimalloc::MiMalloc.alloc(l)
        }
        unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
            add(l.size());
            mimalloc::MiMalloc.alloc_zeroed(l)
        }
        unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
            LIVE.fetch_sub(l.size() as u64, Relaxed);
            mimalloc::MiMalloc.dealloc(p, l)
        }
        unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
            LIVE.fetch_sub(l.size() as u64, Relaxed);
            add(n);
            mimalloc::MiMalloc.realloc(p, l, n)
        }
    }
    #[global_allocator]
    static GLOBAL: Counting = Counting;
    pub fn snap() -> (u64, u64, u64, u64) {
        (ALLOCS.load(Relaxed), BYTES.load(Relaxed), LIVE.load(Relaxed), PEAK.load(Relaxed))
    }
}

mod bench;
#[cfg(feature = "prof")]
mod prof;
mod crash;
mod gorand;
mod serve;

use hstore::{Options, Query, Store};
use std::collections::HashMap;
use std::io::Read;
use std::time::Instant;

pub fn die<T, E: std::fmt::Display>(r: Result<T, E>) -> T {
    match r {
        Ok(v) => v,
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1)
        }
    }
}

fn usage() -> ! {
    eprintln!(
        "usage: rstore <command> [flags] <dir>
  ingest   [-batch 1000] [-tail 250000] -stdin      ingest events framed by `hstore gen-stream`
  compact | rebuild | scrub | verify | gc
  query    -json '<Query>'
  bench-open -specs F | bench-queries -specs F [-runs 30] [-norandom] | bench-rebuild   (-out F)
  serve                                           JSON lines on stdin/stdout (harness)
  crashworker DIR BASE                            crash-loop worker"
    );
    std::process::exit(2)
}

pub struct Flags {
    pub kv: HashMap<String, String>,
    pub args: Vec<String>,
}

impl Flags {
    fn parse(a: &[String]) -> Flags {
        let bools = ["stdin", "norandom"];
        let mut kv = HashMap::new();
        let mut args = vec![];
        let mut i = 0;
        while i < a.len() {
            if let Some(k) = a[i].strip_prefix('-') {
                let k = k.trim_start_matches('-');
                if let Some((k, v)) = k.split_once('=') {
                    kv.insert(k.to_string(), v.to_string());
                } else if bools.contains(&k) {
                    kv.insert(k.to_string(), "true".into());
                } else {
                    kv.insert(k.to_string(), a.get(i + 1).cloned().unwrap_or_default());
                    i += 1;
                }
            } else {
                args.push(a[i].clone());
            }
            i += 1;
        }
        Flags { kv, args }
    }
    pub fn int(&self, k: &str, d: i64) -> i64 {
        self.kv.get(k).and_then(|v| v.parse().ok()).unwrap_or(d)
    }
    pub fn str(&self, k: &str, d: &str) -> String {
        self.kv.get(k).cloned().unwrap_or_else(|| d.to_string())
    }
    pub fn flag(&self, k: &str) -> bool {
        self.kv.get(k).map(|v| v == "true").unwrap_or(false)
    }
}

fn main() {
    hstore::config::from_env();
    let argv: Vec<String> = std::env::args().collect();
    if argv.len() < 2 {
        usage();
    }
    let cmd = argv[1].as_str();
    match cmd {
        "serve" => return serve::main(),
        "crashworker" => return crash::main(&argv[2..]),
        _ => {}
    }
    // HSTORE_PROF=path: sample the command with SIGPROF (perf is unavailable in containers) and write
    // path.svg (flamegraph) and path.txt (top functions by self samples).
    #[cfg(feature = "prof")]
    let _prof = std::env::var("HSTORE_PROF").ok().map(prof::Prof::start);
    let fl = Flags::parse(&argv[2..]);
    let Some(dir) = fl.args.first().cloned() else { usage() };
    let out = fl.str("out", "/dev/stdout");
    let open = |o: Options| die(Store::open(&dir, o));
    match cmd {
        "ingest" => {
            let batch = fl.int("batch", 1000) as usize;
            let s = open(Options { auto_compact_rows: fl.int("tail", 250_000) as usize, ..Default::default() });
            if !fl.flag("stdin") {
                eprintln!("rstore ingest needs -stdin (the generator is Go's: hstore gen-stream -rows N | rstore ingest -stdin DIR)");
                std::process::exit(2);
            }
            let t0 = Instant::now();
            let mut total = 0usize;
            let mut r = std::io::BufReader::with_capacity(1 << 20, std::io::stdin().lock());
            let mut b = Vec::with_capacity(batch);
            let mut p = vec![];
            loop {
                let mut h = [0u8; 4];
                match r.read_exact(&mut h) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                    Err(e) => die(Err::<(), _>(e)),
                }
                p.resize(u32::from_le_bytes(h) as usize, 0);
                die(r.read_exact(&mut p));
                b.push(die(hstore::event::decode_event(&p)));
                total += 1;
                if b.len() == batch {
                    die(s.append(std::mem::replace(&mut b, Vec::with_capacity(batch))));
                }
            }
            if !b.is_empty() {
                die(s.append(b));
            }
            let ack = t0.elapsed().as_secs_f64();
            let t1 = Instant::now();
            die(s.compact());
            let fin = t1.elapsed().as_secs_f64();
            s.close();
            bench::emit(&out, &serde_json::json!({"events": total, "ack_s": ack, "final_compact_s": fin, "total_s": t0.elapsed().as_secs_f64(),
                "peak_rss_mib": bench::rss_mib("VmHWM"), "rss_mib": bench::rss_mib("VmRSS")}));
        }
        "compact" => {
            let s = open(Options::default());
            let t0 = Instant::now();
            die(s.compact());
            println!("compacted in {:?}", t0.elapsed());
            s.close();
        }
        "rebuild" => {
            let s = open(Options::default());
            let t0 = Instant::now();
            die(s.rebuild());
            println!("rebuilt in {:?} {:?}", t0.elapsed(), s.stats());
            s.close();
        }
        "scrub" => {
            let s = open(Options::default());
            let t0 = Instant::now();
            die(s.scrub_log());
            println!("log checksums ok in {:?}", t0.elapsed());
            s.close();
        }
        "verify" => {
            let s = open(Options::default());
            die(s.compact());
            let (got, w) = die(s.part_digests());
            s.close();
            let (want, _) = die(hstore::store::rebuild_digests(None, &dir, w));
            if got != want {
                die(Err::<(), _>("derived files differ from a fresh rebuild"));
            }
            println!("ok: {} parts equal a rebuild at watermark {w}", got.len());
        }
        "gc" => {
            let s = open(Options::default());
            die(s.gc_log());
            s.close();
        }
        "query" => {
            let q: Query = die(serde_json::from_str(&fl.str("json", "{}")));
            let s = open(Options::default());
            for r in die(s.query(&q)) {
                let ratio = |a: i64, b: i64| if b == 0 { 0.0 } else { a as f64 / b as f64 };
                println!(
                    "{:?} pageviews={} visitors={} sessions={} bounce={:.3} avg_s={:.1} views_per_session={:.2} events={}",
                    r.key,
                    r.pageviews,
                    r.visitors,
                    r.sessions,
                    ratio(r.bounces, r.sessions),
                    ratio(r.duration_us, r.sessions) / 1e6,
                    ratio(r.pageviews, r.sessions),
                    r.events
                );
            }
            s.close();
        }
        "bench-open" | "bench-queries" | "bench-rebuild" | "bench-allocs" | "bench-decode" => bench::run(cmd, &dir, &fl, &out),
        _ => usage(),
    }
}
