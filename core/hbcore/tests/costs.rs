// Native timing breakdown of build/merge/encode on a real day (HB_DAY=path to an HBD1 blob). Ignored by
// default: cargo test --release -p hbcore --test costs -- --ignored --nocapture
use hbcore::{day, merge, rollup, seg, codec};
use std::time::Instant;

#[test]
#[ignore]
fn costs() {
    let Ok(p) = std::env::var("HB_DAY") else { return };
    let blob = std::fs::read(p).unwrap();
    let d = day::decode(&day::split_blob(&blob).unwrap()).unwrap();
    let mut evs = Vec::new();
    d.to_events(&mut evs).unwrap();
    evs.sort_by_key(|e| e.ts); // log order
    let t = |name: &str, f: &mut dyn FnMut()| {
        let mut v = vec![];
        for _ in 0..5 { let t0 = Instant::now(); f(); v.push(t0.elapsed().as_secs_f64() * 1e3); }
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!("{name:40} {:8.3} ms", v[2]);
    };
    let n = 1000;
    t("build 1000", &mut || { day::build(d.site, d.day, &evs[..n]).unwrap(); });
    let b1 = day::build(d.site, d.day, &evs[..n]).unwrap();
    t("encode HBD1 1000", &mut || { day::encode(&b1); });
    t("seg encode lz4 1000", &mut || { seg::encode(&b1, None, 0, 0, merge::FULL_HI, codec::LZ4); });
    t("seg encode raw 1000", &mut || { seg::encode(&b1, None, 0, 0, merge::FULL_HI, codec::RAW); });
    let parts: Vec<_> = evs.chunks(1000).map(|c| day::build(d.site, d.day, c).unwrap()).collect();
    let ins: Vec<&day::Day> = parts.iter().collect();
    t("merge 41 parts", &mut || { merge::merge(d.site, d.day, &ins, 0, merge::FULL_HI).unwrap(); });
    let m = merge::merge(d.site, d.day, &ins, 0, merge::FULL_HI).unwrap();
    t("rollup build day", &mut || { rollup::build(&m); });
    t("encode HBD1 day", &mut || { day::encode(&m); });
    t("seg encode lz4 day", &mut || { seg::encode(&m, None, 0, 0, merge::FULL_HI, codec::LZ4); });
    let e = seg::encode(&m, None, 0, 0, merge::FULL_HI, codec::LZ4);
    t("seg inflate+decode day", &mut || { let raw = seg::inflate(&seg::split(&e.obj).unwrap()).unwrap(); day::decode(&seg::cols_of(&raw)).unwrap(); });
    t("build day (v0.1 path)", &mut || { day::build(d.site, d.day, &evs).unwrap(); });
}

#[test]
#[ignore]
fn merge_dims() {
    let Ok(p) = std::env::var("HB_DAY") else { return };
    let blob = std::fs::read(p).unwrap();
    let d = day::decode(&day::split_blob(&blob).unwrap()).unwrap();
    let mut evs = Vec::new();
    d.to_events(&mut evs).unwrap();
    evs.sort_by_key(|e| e.ts);
    let blobs: Vec<Vec<u8>> = evs.chunks(1000).map(|c| day::encode(&day::build(d.site, d.day, c).unwrap()).blob).collect();
    let time = |dims: &[usize]| {
        let parts: Vec<day::Day> = blobs.iter().map(|b| {
            let mut cols = day::split_blob(b).unwrap();
            for c in day::C_DIM0..day::NCOLS { if !dims.contains(&((c - day::C_DIM0) / 2)) { cols[c] = None; } }
            day::decode(&cols).unwrap()
        }).collect();
        let ins: Vec<&day::Day> = parts.iter().collect();
        let mut v = vec![];
        for _ in 0..5 { let t0 = Instant::now(); merge::merge(d.site, d.day, &ins, 0, merge::FULL_HI).unwrap(); v.push(t0.elapsed().as_secs_f64() * 1e3); }
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[2]
    };
    let base = time(&[]);
    println!("no dims {base:.3} ms");
    for dim in 0..hbcore::event::NDIMS {
        let per_user = d.dims[dim].per_user;
        println!("{:16} dict {:6} per_user {per_user}: +{:.3} ms", hbcore::event::DIM_NAMES[dim], d.dims[dim].dict_n, time(&[dim]) - base);
    }
}
