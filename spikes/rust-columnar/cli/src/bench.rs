//! Benchmark phases (Go: cmd/hstore bench-* and benchq.RunAll). The query set is Go's: the harness
//! dumps benchq.Specs() and RandomSpecs(300, 2025) to a JSON file (`hharness specs`), so both
//! engines run exactly the same queries and their results can be compared as JSON.

use crate::{die, Flags};
use hstore::analysis::{FunnelQuery, RetentionQuery};
use hstore::{Options, Query, Store};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::time::Instant;

#[derive(Deserialize, Clone)]
pub struct Spec {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub q: Option<Query>,
    #[serde(default)]
    pub q2: Option<Query>,
    #[serde(default)]
    pub fq: Option<FunnelQuery>,
    #[serde(default)]
    pub rq: Option<RetentionQuery>,
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub now: i64,
}

#[derive(Deserialize)]
pub struct SpecFile {
    pub open_query: Query,
    pub specs: Vec<Spec>,
    pub randoms: Vec<Spec>,
}

pub fn run_spec(s: &Store, sp: &Spec) -> hstore::Result<Value> {
    Ok(match sp.kind.as_str() {
        "query" => json!(s.query(sp.q.as_ref().unwrap())?),
        "compare" => {
            let a = s.query(sp.q.as_ref().unwrap())?;
            let b = s.query(sp.q2.as_ref().unwrap())?;
            json!([a, b])
        }
        "funnel" => json!(s.funnel(sp.fq.as_ref().unwrap())?),
        "retention" => json!(s.retention(sp.rq.as_ref().unwrap())?),
        "realtime" => json!(s.realtime(&sp.site, sp.now)?),
        k => return Err(hstore::Error::msg(format!("unknown spec kind {k}"))),
    })
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_micros() as f64 / 1000.0
}

fn pct(xs: &[f64], p: f64) -> f64 {
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    s[((s.len() as f64 * p) as usize).min(s.len() - 1)]
}

pub fn rss_mib(field: &str) -> f64 {
    let Ok(b) = std::fs::read_to_string("/proc/self/status") else { return 0.0 };
    for l in b.lines() {
        if let Some(v) = l.strip_prefix(&format!("{field}:")) {
            let kb: f64 = v.trim().trim_end_matches("kB").trim().parse().unwrap_or(0.0);
            return kb / 1024.0;
        }
    }
    0.0
}

fn walk(d: &str) -> Vec<String> {
    let mut out = vec![];
    if let Ok(rd) = std::fs::read_dir(d) {
        for e in rd.flatten() {
            let p = e.path().to_string_lossy().to_string();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                out.extend(walk(&p));
            } else {
                out.push(p);
            }
        }
    }
    out
}

pub fn emit(path: &str, v: &Value) {
    die(std::fs::write(path, serde_json::to_vec(v).unwrap()));
}

fn mem_report(m: &mut Map<String, Value>) {
    m.insert("rss_warm_mib".into(), json!(rss_mib("VmRSS")));
    m.insert("peak_rss_mib".into(), json!(rss_mib("VmHWM")));
    m.insert("rss_anon_mib".into(), json!(rss_mib("RssAnon")));
    m.insert("rss_file_mib".into(), json!(rss_mib("RssFile")));
}

pub fn run(cmd: &str, dir: &str, fl: &Flags, out: &str) {
    let load = || -> SpecFile { die(serde_json::from_slice(&die(std::fs::read(fl.str("specs", "specs.json"))))) };
    match cmd {
        "bench-open" => {
            let sf = load();
            let t0 = Instant::now();
            let s = die(Store::open(dir, Options::default()));
            let open_ms = ms(t0);
            let rss_open = rss_mib("VmRSS");
            let t1 = Instant::now();
            die(s.query(&sf.open_query));
            let first = ms(t1);
            s.close();
            emit(out, &json!({"open_ms": open_ms, "first_query_ms": first, "rss_open_mib": rss_open, "rss_first_query_mib": rss_mib("VmRSS")}));
        }
        "bench-queries" => {
            let sf = load();
            let runs = fl.int("runs", 30) as usize;
            let s = die(Store::open(dir, Options::default()));
            let mut res = Map::new();
            let mut timings = Map::new();
            let mut cold = 0.0;
            for sp in &sf.specs {
                let t0 = Instant::now();
                let v = die(run_spec(&s, sp).map_err(|e| format!("{}: {e}", sp.name)));
                cold += ms(t0);
                res.insert(format!("q:{}", sp.name), v);
            }
            for sp in &sf.specs {
                let mut xs = Vec::with_capacity(runs);
                for _ in 0..runs {
                    let t0 = Instant::now();
                    die(run_spec(&s, sp).map_err(|e| format!("{}: {e}", sp.name)));
                    xs.push(ms(t0));
                }
                timings.insert(sp.name.clone(), json!([pct(&xs, 0.5), pct(&xs, 0.95)]));
            }
            let mut m = Map::new();
            // Memory after the dashboard alone, then after the random queries (Go reports the latter).
            m.insert("rss_dashboard_mib".into(), json!(rss_mib("VmRSS")));
            if !fl.flag("norandom") {
                for sp in &sf.randoms {
                    let v = die(run_spec(&s, sp).map_err(|e| format!("{}: {e}", sp.name)));
                    res.insert(format!("q:{}", sp.name), v);
                }
            }
            m.insert("results".into(), Value::Object(res));
            m.insert("timings".into(), Value::Object(timings));
            m.insert("cold_all_ms".into(), json!(cold));
            mem_report(&mut m);
            emit(out, &Value::Object(m));
            s.close();
        }
        "bench-rebuild" => {
            let s = die(Store::open(dir, Options::default()));
            let t0 = Instant::now();
            die(s.rebuild());
            let sec = t0.elapsed().as_secs_f64();
            s.close();
            emit(out, &json!({"rebuild_s": sec, "peak_rss_mib": rss_mib("VmHWM")}));
        }
        "bench-allocs" => allocs(dir, &load()),
        "bench-decode" => {
            // Decompresses every section of every part (the canonical form), -runs times.
            let runs = fl.int("runs", 5) as usize;
            let mut files = vec![];
            for e in walk(&format!("{dir}/parts")) {
                if e.ends_with(".col") {
                    files.push(die(std::fs::read(&e)));
                }
            }
            let comp: usize = files.iter().map(|f| f.len()).sum();
            let mut raw = 0usize;
            let mut xs = vec![];
            for _ in 0..runs {
                let t0 = Instant::now();
                raw = 0;
                for f in &files {
                    raw += die(hstore::canon::canonical(f)).len();
                }
                xs.push(ms(t0));
            }
            emit(out, &json!({"parts": files.len(), "file_mib": comp as f64 / 1048576.0, "raw_mib": raw as f64 / 1048576.0, "ms_p50": pct(&xs, 0.5)}));
        }
        _ => unreachable!(),
    }
}

/// Allocations of the dashboard (the 49 specs) in a fresh process: the cold pass, then one warm
/// pass; heap = live bytes after. Needs the `countalloc` build.
#[cfg(feature = "countalloc")]
fn allocs(dir: &str, sf: &SpecFile) {
    use crate::counting::snap;
    let s = die(Store::open(dir, Options::default()));
    let (a0, b0, _, _) = snap();
    for sp in &sf.specs {
        die(run_spec(&s, sp));
    }
    let (a1, b1, live1, _) = snap();
    for sp in &sf.specs {
        die(run_spec(&s, sp));
    }
    let (a2, b2, live2, peak) = snap();
    emit("/dev/stdout", &json!({"cold_allocs": a1 - a0, "cold_alloc_mib": (b1 - b0) as f64 / 1048576.0,
        "warm_allocs": a2 - a1, "warm_alloc_mib": (b2 - b1) as f64 / 1048576.0,
        "heap_after_cold_mib": live1 as f64 / 1048576.0, "heap_after_warm_mib": live2 as f64 / 1048576.0,
        "peak_heap_mib": peak as f64 / 1048576.0, "rss_mib": rss_mib("VmRSS")}));
    s.close();
}

#[cfg(not(feature = "countalloc"))]
fn allocs(_: &str, _: &SpecFile) {
    die(Err::<(), _>("bench-allocs needs a build with --features countalloc"));
}
