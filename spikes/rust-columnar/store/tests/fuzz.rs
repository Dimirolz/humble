//! Deterministic fuzz loops over the targets of Go's fuzz_test.go (stable Rust, no coverage
//! guidance): each loop runs the seed corpus, then FUZZ_ITERS seeded mutations of it (defaults sized
//! for `cargo test`; FUZZ_SCALE=N multiplies them for a long run). A panicking input is written to
//! $FUZZ_CRASH_DIR (default the temp dir) before the test fails. The coverage-guided versions of
//! the same targets are in ../../fuzz (cargo-fuzz, nightly).

mod common;
mod fuzzlib;

use common::*;
use fuzzlib::*;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::Instant;

/// FUZZ_ITERS sets every loop's count; FUZZ_SCALE multiplies each loop's default instead.
fn iters(def: usize) -> usize {
    let scale: usize = std::env::var("FUZZ_SCALE").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    std::env::var("FUZZ_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or(def * scale)
}

fn seed() -> u64 {
    std::env::var("FUZZ_SEED").ok().and_then(|v| v.parse().ok()).unwrap_or(1)
}

/// Runs f on b; on a panic saves b and fails with the path of the reproducer.
fn run<T>(name: &str, i: usize, b: &[u8], f: impl FnOnce() -> T) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(v) => v,
        Err(e) => {
            let dir = std::env::var("FUZZ_CRASH_DIR").unwrap_or_else(|_| std::env::temp_dir().to_string_lossy().into_owned());
            let p = format!("{dir}/crash-{name}-{i}.bin");
            let _ = std::fs::write(&p, b);
            let msg = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
            panic!("{name}: input {i} panicked ({msg}); reproducer in {p}");
        }
    }
}

/// FUZZ_DUMP_CORPUS=DIR writes the seed corpora in the input format of the cargo-fuzz targets.
fn dump(name: &str, inputs: &[Vec<u8>]) {
    if let Ok(d) = std::env::var("FUZZ_DUMP_CORPUS") {
        let dir = format!("{d}/{name}");
        std::fs::create_dir_all(&dir).unwrap();
        for (i, b) in inputs.iter().enumerate() {
            std::fs::write(format!("{dir}/seed-{i}"), b).unwrap();
        }
    }
}

fn go_testdata(name: &str) -> Option<Vec<u8>> {
    std::fs::read(format!("{}/../../go-columnar-v3/store/testdata/{name}", env!("CARGO_MANIFEST_DIR"))).ok()
}

/// Generic loop: corpus first, then mutations. `stat` buckets each result for the report.
fn fuzz_loop(name: &str, def: usize, corpus: Vec<Vec<u8>>, post: impl Fn(&mut Rng, &mut Vec<u8>), target: impl Fn(&[u8]) -> usize) {
    dump(name, &corpus);
    let n = iters(def);
    let mut r = Rng::new(seed(), name.len() as u64);
    let mut hist = [0usize; 8];
    let t0 = Instant::now();
    for (i, b) in corpus.iter().enumerate() {
        hist[run(name, i, b, || target(b)).min(7)] += 1;
    }
    let refs: Vec<&[u8]> = corpus.iter().map(|c| c.as_slice()).collect();
    for i in 0..n {
        let base = refs[r.int_n(refs.len())];
        let mut b = mutate(&mut r, base, &refs);
        post(&mut r, &mut b);
        hist[run(name, corpus.len() + i, &b, || target(&b)).min(7)] += 1;
    }
    eprintln!("{name}: {} inputs in {:.1}s, outcome histogram {:?}", n + corpus.len(), t0.elapsed().as_secs_f64(), &hist[..]);
}

#[test]
fn fuzz_log_frames() {
    // Half of the inputs get their frame checksums fixed, so the record decoder is reached.
    fuzz_loop("log_frames", 200_000, log_frames_corpus(), |r, b| {
        if r.int_n(2) == 0 {
            fix_frame_crcs(b)
        }
    }, |b| log_frames(b).min(1));
}

#[test]
fn fuzz_decode_record() {
    fuzz_loop("decode_record", 500_000, decode_record_corpus(), |_, _| {}, |b| decode_record_rt(b) as usize);
}

#[test]
fn fuzz_recover_log() {
    let mut corpus = recover_log_corpus();
    if let Some(b) = go_testdata("log-v1/0000000001-00000000000000000001.seg") {
        corpus.push(b);
    }
    // Fix frame checksums past the segment header half of the time.
    fuzz_loop("recover_log", 20_000, corpus, |r, b| {
        if r.int_n(2) == 0 && b.len() > hstore::log::SEG_HEADER_SIZE {
            fix_frame_crcs(&mut b[hstore::log::SEG_HEADER_SIZE..])
        }
    }, |b| recover_log_target(b) as usize);
}

#[test]
fn fuzz_part_file() {
    let mut corpus = part_file_corpus();
    if let Some(b) = go_testdata("part-v3.col") {
        corpus.push(b); // written by Go
    }
    fuzz_loop("part_file", 20_000, corpus, |_, _| {}, |b| exercise_part(b) as usize);
}

#[test]
fn fuzz_part_sections_v3() {
    let corpus = part_sections_corpus();
    let per = corpus.len() / 3; // the corpus lists FixedZstd, Packed, PackedZstd in turn
    dump("part_sections_v3", &corpus.iter().enumerate().map(|(i, c)| [&[(i / per) as u8][..], &c.sec.to_le_bytes(), &c.data].concat()).collect::<Vec<_>>());
    let datas: Vec<&[u8]> = corpus.iter().map(|c| c.data.as_slice()).collect();
    let name = "part_sections_v3";
    let n = iters(10_000);
    let mut r = Rng::new(seed(), 77);
    let mut hist = [0usize; 3];
    let t0 = Instant::now();
    let nsecs = |b: &[u8]| hstore::part::parse_part_header(b, b.len() as u64).map(|h| h.6.secs.len()).unwrap_or(1);
    for i in 0..corpus.len() + n {
        let c = &corpus[i % corpus.len()];
        let (sec, data) = if i < corpus.len() {
            (c.sec, c.data.clone())
        } else {
            let base = &corpus[r.int_n(corpus.len())];
            let mut sec = base.sec;
            if r.int_n(5) == 0 {
                sec = r.int_n(nsecs(&base.file)) as u16; // any section, structural or block
            }
            // Mutate the section bytes, or take the original section's raw bytes and mutate them.
            let data = if r.int_n(3) == 0 {
                let h = hstore::part::parse_part_header(&base.file, base.file.len() as u64).unwrap();
                let s = &h.6.secs[sec as usize];
                let start = (h.7 + s.off) as usize;
                let stored = &base.file[start..start + s.clen as usize];
                let rawb = if s.flags & hstore::part::SEC_ZSTD != 0 {
                    let mut d = vec![];
                    hstore::part::zstd_decompress_into(stored, &mut d, s.raw_len as usize).unwrap();
                    d
                } else {
                    stored.to_vec()
                };
                mutate(&mut r, &rawb, &datas)
            } else {
                mutate(&mut r, &base.data, &datas)
            };
            (sec, data)
        };
        let file = if i < corpus.len() { c.file.clone() } else { corpus[r.int_n(corpus.len())].file.clone() };
        let mut input = (sec as u32).to_le_bytes().to_vec();
        input.extend_from_slice(&data);
        hist[run(name, i, &input, || part_sections_v3(&file, sec, &data)) as usize] += 1;
    }
    eprintln!("{name}: {} inputs in {:.1}s, outcome histogram {:?}", n + corpus.len(), t0.elapsed().as_secs_f64(), hist);
}

#[test]
fn fuzz_prop_value() {
    let corpus = prop_corpus();
    dump("prop_value", &corpus.iter().map(|(p, k)| [&[k.len() as u8][..], k.as_bytes(), p].concat()).collect::<Vec<_>>());
    let ps: Vec<Vec<u8>> = corpus.iter().map(|c| c.0.clone()).collect();
    let refs: Vec<&[u8]> = ps.iter().map(|p| p.as_slice()).collect();
    let n = iters(300_000);
    let mut r = Rng::new(seed(), 5);
    for i in 0..corpus.len() + n {
        let (p, k) = if i < corpus.len() {
            corpus[i].clone()
        } else {
            let (p, k) = &corpus[r.int_n(corpus.len())];
            let k = if r.int_n(4) == 0 { String::from_utf8_lossy(&mutate(&mut r, k.as_bytes(), &[])).into_owned() } else { k.clone() };
            (mutate(&mut r, p, &refs), k)
        };
        run("prop_value", i, &p, || prop_value_target(&p, &k));
    }
    eprintln!("prop_value: {} inputs", n + corpus.len());
}
