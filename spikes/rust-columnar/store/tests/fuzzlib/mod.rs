//! Fuzz targets (Go: fuzz_test.go), shared by the deterministic loops of tests/fuzz.rs (stable
//! Rust, `cargo test`) and the coverage-guided cargo-fuzz targets in fuzz/ (nightly), which
//! include this file and ../common/mod.rs by path. Every target asserts what its Go counterpart
//! asserts; the only allowed outcome on bad input is an error, never a panic.
#![allow(dead_code)]

use crate::common::*;
use hstore::analysis::scan_view_events;
use hstore::config::set_codec;
use hstore::enc::*;
use hstore::event::*;
use hstore::log::{append_frame, recover_log, scan_frames, seg_header, seg_name, AppendReq};
use hstore::mem::{MemDay, MergedView};
use hstore::part::*;
use hstore::query::{parse_time_group, Compiled};
use hstore::rollup::{ROLL_ALL, ROLL_ENTRY};
use hstore::scan::{merge_partials, scan_view};
use hstore::stitch::build_stitch;
use hstore::varint::{put_uvarint, put_varint, put_str};
use hstore::view::View;
use hstore::{Codec, Event, Filter, Query, Tombstone, M_ALL};
use std::sync::{Arc, OnceLock};

// ---------------------------------------------------------------------------------------------
// The log

pub fn seed_log() -> Vec<u8> {
    let mut b = vec![];
    let mut r = Rng::new(1, 1);
    let evs = tiny_events(&mut r, 8, "s", DAY2025);
    let mut p = vec![];
    for (i, e) in evs.iter().enumerate() {
        p.clear();
        append_event(&mut p, i as u64 + 1, e);
        append_frame(&mut b, &p);
    }
    p.clear();
    append_tomb(&mut p, 20, &Tombstone { site: "s".into(), before: DAY2025, ..Default::default() });
    append_frame(&mut b, &p);
    p.clear();
    append_seal(&mut p, 21);
    append_frame(&mut b, &p);
    b
}

pub fn log_frames_corpus() -> Vec<Vec<u8>> {
    let s = seed_log();
    vec![s.clone(), s[..s.len() / 2].to_vec(), vec![], vec![0; 100]]
}

/// FuzzLogFrames: arbitrary bytes never panic; the valid prefix is really valid, and re-framing what
/// was accepted gives back the same prefix.
pub fn log_frames(b: &[u8]) -> usize {
    let mut recs = 0usize;
    let (n, err) = scan_frames(b, |_| {
        recs += 1;
        Ok(())
    });
    err.expect("callback never fails");
    assert!(n <= b.len(), "n={n}");
    let mut off = 0usize;
    for _ in 0..recs {
        off += 8 + u32::from_le_bytes(b[off..off + 4].try_into().unwrap()) as usize;
    }
    assert_eq!(off, n, "frames sum to {off}, prefix {n}");
    recs
}

/// Recomputes the CRC of every frame whose length fits, so that mutated payloads reach the record
/// decoder behind the checksum (the loop's analogue of what coverage guidance cannot do either).
pub fn fix_frame_crcs(b: &mut [u8]) {
    let mut off = 0usize;
    while off + 8 <= b.len() {
        let n = u32::from_le_bytes(b[off..off + 4].try_into().unwrap()) as usize;
        if n > b.len() - off - 8 {
            break;
        }
        let c = crc(&b[off + 8..off + 8 + n]);
        b[off + 4..off + 8].copy_from_slice(&c.to_le_bytes());
        off += 8 + n;
    }
}

pub fn decode_record_corpus() -> Vec<Vec<u8>> {
    let mut r = Rng::new(1, 2);
    let mut out = vec![];
    for (i, e) in tiny_events(&mut r, 4, "s", DAY2025).iter().enumerate() {
        let mut p = vec![];
        append_event(&mut p, i as u64 + 1, e);
        out.push(p);
    }
    let mut p = vec![];
    append_tomb(&mut p, 9, &Tombstone { site: "x".into(), before: 5, ..Default::default() });
    out.push(p);
    let mut p = vec![];
    append_seal(&mut p, 3);
    out.push(p);
    out
}

/// FuzzDecodeRecord bypasses the CRC to reach the payload parser, and checks a round trip.
pub fn decode_record_rt(b: &[u8]) -> bool {
    let Ok(rec) = decode_record(b) else { return false };
    if rec.kind == KIND_EVENT {
        let mut p = vec![];
        append_event(&mut p, rec.lsn, &rec.ev);
        let re = decode_record(&p).unwrap_or_else(|e| panic!("round trip: {e}"));
        assert_eq!(re.ev, rec.ev, "round trip");
    }
    true
}

pub fn recover_log_corpus() -> Vec<Vec<u8>> {
    let mut a = seg_header(1, 1);
    a.extend_from_slice(&seed_log());
    vec![a, seg_header(1, 1), seg_header(1, 1)[..10].to_vec()]
}

/// FuzzRecoverLog: recovery of an arbitrary last segment either fails or gives a usable log; it
/// must not panic, and appending afterwards must work.
pub fn recover_log_target(b: &[u8]) -> bool {
    let fs = CrashFs::new(1);
    let f = fs_ref(&fs);
    f.mkdir_all("/l").unwrap();
    let mut x = f.create(&format!("/l/{}", seg_name(1, 1))).unwrap();
    x.write(b).unwrap();
    x.sync().unwrap();
    drop(x);
    f.sync_dir("/l").unwrap();
    let Ok(w) = recover_log(f.clone(), "/l", 0, 1 << 20, |_| Ok(())) else { return false };
    let h = w.start(Box::new(|_, _| {}));
    let e = Event { site: "s".into(), ts: DAY2025, ..Default::default() };
    let r = h.submit(AppendReq { events: vec![e], tomb: None, rotate: false, lsn: 0, done: None });
    h.close();
    r.expect("append after recovery");
    true
}

// ---------------------------------------------------------------------------------------------
// Part files

fn build_mem(site: &str, evs: &[Event], day: i64) -> MemDay {
    let mut m = MemDay::new(site, day);
    for (i, e) in evs.iter().enumerate() {
        if day_of(e.ts) == day {
            m.add(i as u64 + 1, e);
        }
    }
    m
}

static CODEC_MU: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// The golden day encoded as a v3 part with the given codec.
pub fn golden_part(codec: Codec) -> Vec<u8> {
    let _g = CODEC_MU.lock();
    let day = day_of(DAY2025);
    let v = View::Merged(Arc::new(MergedView::new(day, None, build_mem("s", &golden_events(), day).snap())));
    let old = hstore::config::default_codec();
    set_codec(codec);
    let b = encode_part("s", &v);
    set_codec(old);
    b.expect("encode golden part")
}

pub fn part_file_corpus() -> Vec<Vec<u8>> {
    let b = golden_part(Codec::Packed);
    vec![b.clone(), b[..64].to_vec(), PART_MAGIC.to_vec()]
}

fn filter(dim: &str, op: &str, v: &str) -> Filter {
    Filter { dim: dim.into(), op: op.into(), values: Some(vec![v.into()]) }
}

/// exercisePart reads everything and runs queries, through both the scan and the rollup paths;
/// only errors are allowed, never a panic.
/// Returns how far the input got: 0 rejected on open, 1 opened, 2 stitched (queries ran).
pub fn exercise_part(raw: &[u8]) -> u8 {
    let fs = CrashFs::new(1);
    let f = fs_ref(&fs);
    f.mkdir_all("/p").unwrap();
    let mut x = f.create("/p/f.col").unwrap();
    x.write(raw).unwrap();
    drop(x);
    let Ok(p) = open_part(&*f, "/p/f.col", 1, DictCache::new(1 << 20)) else { return 0 };
    let v = View::Part(Arc::new(p));
    let _ = v.ts();
    let _ = v.typ();
    let _ = v.frags();
    let _ = v.stable();
    for i in 0..NUM_DIMS {
        let _ = v.dim(i);
    }
    if v.frags().is_err() {
        return 1;
    }
    let Ok(st) = build_stitch(std::slice::from_ref(&v)) else { return 1 };
    static KTM: OnceLock<Arc<hstore::tz::Loc>> = OnceLock::new();
    let ktm = KTM.get_or_init(|| hstore::tz::load("Asia/Kathmandu").unwrap()).clone();
    for g in ["", "path", "entry_page", "time:hour", "prop:plan"] {
        let c = Compiled {
            q: Query { site: "s".into(), from: 0, to: 1 << 62, group_by: g.into(), filters: vec![filter("country", "neq", "x")], ..Default::default() },
            metrics: M_ALL,
            unit: parse_time_group(g).unwrap_or(0),
            loc: ktm.clone(),
            sessions: true,
        };
        if let Ok(ps) = scan_view(&c, &v, Some(&st), None) {
            let n = v.num_users().unwrap_or(0);
            let _ = merge_partials(&c, Some(&st), &[ps], n);
        }
    }
    // The rollup path: whole day, nothing or one filter on the group's dimension.
    for g in ["", "path", "country", "entry_page", "exit_page", "time:week"] {
        for fl in [vec![], vec![filter("country", "eq", "x")], vec![filter("path", "neq", "x")]] {
            for order in ["", "visitors"] {
                let c = Compiled {
                    q: Query { site: "s".into(), from: 0, to: 1 << 62, group_by: g.into(), filters: fl.clone(), limit: 3, order_by: order.into(), ..Default::default() },
                    metrics: M_ALL,
                    unit: parse_time_group(g).unwrap_or(0),
                    loc: hstore::tz::utc(),
                    sessions: true,
                };
                if let Ok(ps) = scan_view(&c, &v, Some(&st), None) {
                    let n = v.num_users().unwrap_or(0);
                    let _ = merge_partials(&c, Some(&st), &[ps], n);
                }
            }
        }
    }
    let _ = scan_view_events("s", &v, &mut |_| Ok(()));
    2
}

/// One FuzzPartSectionsV3 input: a valid file, the section to replace, its new bytes.
#[derive(Clone)]
pub struct SecInput {
    pub file: Arc<Vec<u8>>,
    pub sec: u16,
    pub data: Vec<u8>,
}

pub fn part_sections_corpus() -> Vec<SecInput> {
    let mut out = vec![];
    for codec in [Codec::FixedZstd, Codec::Packed, Codec::PackedZstd] {
        let b = Arc::new(golden_part(codec));
        let (.., v3, _) = parse_part_header(&b, b.len() as u64).expect("golden header");
        let mut add = |sec: usize, data: Vec<u8>| out.push(SecInput { file: b.clone(), sec: sec as u16, data });
        add(v3.block_sec(0, C_DIM0), vec![ENC_BITS, 0, 3, 0xff, 0xff]);
        add(v3.block_sec(0, C_FROWS), vec![ENC_CONST, 1]);
        add(PS_EDGES, vec![1, 0, 3]);
        for r in [0, ROLL_ALL, ROLL_ENTRY] {
            add(PS_ROLL0 + 2 * r, vec![1, 0, 2, ENC_CONST, 0]);
            add(PS_ROLL0 + 2 * r + 1, vec![0xff, 0xff, 0xff, 0x7f]);
        }
    }
    out
}

/// FuzzPartSectionsV3: a valid v3 container with one section replaced by arbitrary bytes
/// (checksums fixed up), so the decoders behind the CRC are reached.
pub fn part_sections_v3(b: &[u8], sec: u16, data: &[u8]) -> u8 {
    if b.len() < PREFIX_SIZE {
        return 0;
    }
    let hl = u32::from_le_bytes(b[12..16].try_into().unwrap()) as usize;
    if hl == 0 || PREFIX_SIZE + hl > b.len() {
        return 0;
    }
    let Ok(h) = parse_part_header(b, b.len() as u64) else { return 0 };
    if sec as usize >= h.6.secs.len() {
        return 0;
    }
    exercise_part(&replace_section_v3(b, &h, sec as usize, data))
}

type Header = (String, i64, usize, i64, i64, u32, PartV3, u64);

/// Rebuilds a v3 file with one section's bytes replaced, as an uncompressed section.
pub fn replace_section_v3(b: &[u8], h: &Header, sec: usize, data: &[u8]) -> Vec<u8> {
    let (site, day, rows, min_ts, max_ts, version, t, data_off) = h;
    let mut out = vec![];
    let mut head = vec![];
    put_str(&mut head, site.as_bytes());
    put_varint(&mut head, *day);
    put_uvarint(&mut head, *rows as u64);
    put_varint(&mut head, *min_ts);
    put_varint(&mut head, *max_ts);
    put_uvarint(&mut head, t.n_users as u64);
    put_uvarint(&mut head, t.n_stable as u64);
    put_uvarint(&mut head, t.blocks.len() as u64);
    for bi in &t.blocks {
        put_uvarint(&mut head, bi.rows as u64);
        put_uvarint(&mut head, bi.frags as u64);
    }
    put_uvarint(&mut head, t.secs.len() as u64);
    for (i, s) in t.secs.iter().enumerate() {
        let start = (*data_off + s.off) as usize;
        let (cur, raw_len, flags) = if i == sec { (data, data.len() as u64, 0u8) } else { (&b[start..start + s.clen as usize], s.raw_len as u64, s.flags) };
        put_uvarint(&mut head, out.len() as u64);
        put_uvarint(&mut head, cur.len() as u64);
        put_uvarint(&mut head, raw_len);
        head.extend_from_slice(&crc(cur).to_le_bytes());
        head.push(flags);
        out.extend_from_slice(cur);
    }
    let mut res = vec![0u8; PREFIX_SIZE];
    res[..8].copy_from_slice(PART_MAGIC);
    res[8..12].copy_from_slice(&version.to_le_bytes());
    res[12..16].copy_from_slice(&(head.len() as u32).to_le_bytes());
    res[16..20].copy_from_slice(&crc(&head).to_le_bytes());
    res.extend_from_slice(&head);
    res.extend_from_slice(&out);
    res
}

// ---------------------------------------------------------------------------------------------
// Properties

pub fn prop_corpus() -> Vec<(Vec<u8>, String)> {
    vec![(br#"{"plan":"pro"}"#.to_vec(), "plan".into()), (br#"{"a":{"b":1}}"#.to_vec(), "a".into()), (b"not json".to_vec(), "x".into())]
}

/// FuzzPropValue: arbitrary property strings.
pub fn prop_value_target(p: &[u8], k: &str) {
    let _ = hstore::json::prop_value(p, k);
}

// ---------------------------------------------------------------------------------------------
// A mutator for the deterministic loops: bit flips, interesting values, truncation, insertion,
// deletion, duplication, splices with other corpus entries and random bytes.

const INTERESTING: [u8; 8] = [0, 1, 0x7f, 0x80, 0xff, 0xfe, 0x40, 0x10];
const INTERESTING32: [u32; 6] = [0, 1, 0x7fff_ffff, 0xffff_ffff, 0x8000_0000, 0x100];

pub fn mutate(r: &mut Rng, base: &[u8], corpus: &[&[u8]]) -> Vec<u8> {
    let mut b = base.to_vec();
    let n = 1 + r.int_n(4);
    for _ in 0..n {
        match r.int_n(11) {
            0 | 1 if !b.is_empty() => {
                let i = r.int_n(b.len());
                b[i] ^= 1 << r.int_n(8);
            }
            2 if !b.is_empty() => {
                let i = r.int_n(b.len());
                b[i] = r.int_n(256) as u8;
            }
            3 if !b.is_empty() => {
                let i = r.int_n(b.len());
                b[i] = INTERESTING[r.int_n(INTERESTING.len())];
            }
            4 if b.len() >= 4 => {
                let i = r.int_n(b.len() - 3);
                b[i..i + 4].copy_from_slice(&INTERESTING32[r.int_n(INTERESTING32.len())].to_le_bytes());
            }
            5 if !b.is_empty() => {
                let k = r.int_n(b.len() + 1);
                b.truncate(k);
            }
            6 => {
                let i = r.int_n(b.len() + 1);
                let k = 1 + r.int_n(16);
                let ins: Vec<u8> = (0..k).map(|_| r.int_n(256) as u8).collect();
                b.splice(i..i, ins);
            }
            7 if !b.is_empty() => {
                let i = r.int_n(b.len());
                let k = 1 + r.int_n((b.len() - i).min(64));
                b.drain(i..i + k);
            }
            8 if !b.is_empty() => {
                let i = r.int_n(b.len());
                let k = 1 + r.int_n((b.len() - i).min(64));
                let dup = b[i..i + k].to_vec();
                let at = r.int_n(b.len() + 1);
                b.splice(at..at, dup);
            }
            9 if !corpus.is_empty() => {
                let o = corpus[r.int_n(corpus.len())];
                if !o.is_empty() {
                    let i = r.int_n(o.len());
                    let k = 1 + r.int_n(o.len() - i);
                    let at = r.int_n(b.len() + 1);
                    let end = (at + k).min(b.len());
                    b.splice(at..end, o[i..i + k].iter().copied());
                }
            }
            10 if r.int_n(8) == 0 => {
                let k = r.int_n(256);
                b = (0..k).map(|_| r.int_n(256) as u8).collect();
            }
            _ => {}
        }
    }
    b
}
