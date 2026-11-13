//! Offline analysis for filtered views: reads a cforacle events JSONL of one site,
//! ingests it with the core, builds every UTC day as sealed visitor shards (S = ceil(n / M)) and reports
//! per day, as JSON lines:
//!   - bytes a filtered dashboard view fetches today (scan columns of every shard);
//!   - FX sizes (per shard and for the day rollup) and the block a lookup returns per filter;
//!   - FX build CPU per shard and the sum CPU of the day rollup (native; Wasm is ~1.5-2x);
//!   - block skipping: the share of shards and of 1,024-row blocks that contain a filter value, in the
//!     current row order (visitor hash) and with visitors re-sorted by a per-visitor key.
//!   fxstat EVENTS.jsonl [M=8000] [SCALE=1: replicate each day's events SCALE times with fresh visitors]
use hbcore::codec;
use hbcore::day::{self, Day};
use hbcore::enc;
use hbcore::event::{self, dim, Event};
use hbcore::fx;
use hbcore::ingest;
use hbcore::json;
use hbcore::merge::{self, FULL_HI};
use hbcore::rollup;
use hbcore::seg;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::time::Instant;

const FILTERS: [(usize, &str); 6] = [
    (dim::COUNTRY, "DE"),
    (dim::PATH, "/section-3"),
    (dim::PATH, "/blog/2013/some-reasonably-long-article-slug-188"),
    (dim::REF_HOST, "github.com"),
    (dim::UTM_SOURCE, "source-2"),
    (dim::BROWSER, "Firefox"),
];

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let m: usize = args.get(2).map_or(8000, |x| x.parse().unwrap());
    let scale: usize = args.get(3).map_or(1, |x| x.parse().unwrap());
    let f = std::fs::File::open(&args[1]).unwrap();
    let mut by_day: BTreeMap<i64, Vec<Vec<u8>>> = BTreeMap::new();
    for line in BufReader::new(f).lines() {
        let line = line.unwrap();
        let doc = json::parse(line.as_bytes()).unwrap();
        let [body, ua, ip, country, city, ts] = doc.fields(0, ["body", "ua", "ip", "country", "city", "ts"]).unwrap();
        let ts = doc.req_i64(ts).unwrap();
        let salt = format!("{:032x}", ts.div_euclid(event::DAY_US) as u128 * 0x9e3779b97f4a7c15);
        for rep in 0..scale {
            let ipv = doc.str_or(ip, b"").unwrap();
            let ipr = if rep == 0 { ipv.to_vec() } else { [ipv, format!("#{rep}").as_bytes()].concat() };
            let facts = ingest::Facts {
                body: doc.str_or(body, b"").unwrap(),
                ua: doc.str_or(ua, b"").unwrap(),
                ip: &ipr,
                country: doc.str_or(country, b"").unwrap(),
                city: doc.str_or(city, b"").unwrap(),
                ts,
                salt: salt.as_bytes(),
                sites: None,
                keep: Vec::new(),
            };
            let mut rec = Vec::new();
            if let Ok(b) = ingest::build(&facts, &mut rec) {
                by_day.entry(b.day).or_default().push(rec);
            }
        }
    }
    for (&dayn, recs) in &by_day {
        let evs: Vec<Event> = recs.iter().map(|r| event::decode(r).unwrap()).collect();
        let site = evs[0].site;
        let whole = day::build(site, dayn, &evs).unwrap();
        let s = whole.n.div_ceil(m as u32).max(1) as u64;
        let shards: Vec<Day> = (0..s)
            .map(|j| merge::merge(site, dayn, &[&whole], (j * FULL_HI / s) as u32, (j + 1) * FULL_HI / s).unwrap())
            .collect();
        let k = 80; // Asia/Tbilisi: local midnight at 20:00 UTC
        let mut out = String::new();
        out += &format!("{{\"day\":{dayn},\"n\":{},\"shards\":{s}", whole.n);
        // what a filtered view fetches today: every scan column of every shard (stored, LZ4)
        let mut scan_bytes = 0usize;
        let mut seg_bytes = 0usize;
        let mut fx_bytes = 0usize;
        let mut fx_ms = Vec::new();
        let mut seal_ms = Vec::new();
        let mut encs = Vec::new();
        for sh in &shards {
            let t = Instant::now();
            let ru = rollup::build(sh);
            let e = seg::encode(sh, Some(&ru), 3, 0, FULL_HI, codec::LZ4);
            seal_ms.push(t.elapsed().as_secs_f64() * 1e3);
            let t = Instant::now();
            let fxs = fx::build(sh, k).unwrap();
            let fe = fx::encode(&fxs, codec::LZ4);
            fx_ms.push(t.elapsed().as_secs_f64() * 1e3);
            seg_bytes += e.obj.len();
            fx_bytes += fe.dir.len() + fe.dat.len();
            let mut need = [false; day::NCOLS];
            for c in [day::C_HEADER, day::C_USER_ROWS, day::C_TYP, day::C_USER_SESS, day::C_SESS_ROWS, day::C_SESS_PV, day::C_SESS_DUR, day::C_TS, day::C_SESS_ENTRY, day::C_SESS_EXIT] {
                need[c] = true;
            }
            for d in [dim::PATH, dim::REF_HOST, dim::COUNTRY, dim::BROWSER, dim::OS, dim::DEVICE, dim::UTM_SOURCE, dim::EVENT_NAME] {
                need[day::dict_col(d)] = true;
                need[day::codes_col(d)] = true;
            }
            for (p, &l) in seg::PHYS.iter().enumerate() {
                if (l as usize) < day::NCOLS && need[l as usize] {
                    scan_bytes += (e.offs[p + 1] - e.offs[p]) as usize;
                }
            }
            encs.push(fe);
        }
        // day rollup FX: the sum of the shards'
        let t = Instant::now();
        let dirs: Vec<fx::Dir> = encs.iter().map(|e| fx::decode_dir(&e.dir, e.dat.len()).unwrap()).collect();
        let dats: Vec<&[u8]> = encs.iter().map(|e| &e.dat[..]).collect();
        let mut arena = Vec::new();
        let sum = fx::sum(&dirs, &dats, &mut arena).unwrap().unwrap();
        let re = fx::encode(&sum, codec::LZ4);
        let sum_ms = t.elapsed().as_secs_f64() * 1e3;
        let rdir = fx::decode_dir(&re.dir, re.dat.len()).unwrap();
        let ru_whole = rollup::encode(&rollup::build(&whole));
        out += &format!(
            ",\"seg_bytes\":{seg_bytes},\"scan_bytes\":{scan_bytes},\"fx_shards_bytes\":{fx_bytes},\"fx_r_dir\":{},\"fx_r_dat\":{},\"rollup_raw\":{}",
            re.dir.len(),
            re.dat.len(),
            ru_whole.blob.len()
        );
        // per (F, G): raw bytes of the R lists, entries, strings, and tag-2 (both pieces) entries
        if std::env::var("FXPAIRS").is_ok() {
            let mut pairs = String::new();
            for f in 0..fx::NFX {
                for j in 0..fx::NFX {
                    let (mut n, mut sb, mut t2, mut raw) = (0usize, 0usize, 0usize, 0usize);
                    for (v, blk) in &sum.dims[f] {
                        if j == f {
                            n += 1;
                            sb += v.len();
                            let mut b = Vec::new();
                            fx::encode_block(&mut b, Some(f), &fx::Block { own: blk.own, ..Default::default() });
                            raw += b.len() - (fx::NFX - 1);
                            continue;
                        }
                        for (key, pm) in &blk.lists[j] {
                            n += 1;
                            sb += key.len() + 1;
                            t2 += (pm.p[0] != Default::default() && pm.p[1] != Default::default()) as usize;
                            let mut b = Vec::new();
                            let mut one = fx::Block::default();
                            one.lists[j].push((key, *pm));
                            fx::encode_block(&mut b, Some(f), &one);
                            raw += b.len();
                        }
                    }
                    pairs += &format!("{}[{f},{j},{n},{sb},{t2},{raw}]", if pairs.is_empty() { "" } else { "," });
                }
            }
            out += &format!(",\"pairs\":[{pairs}]");
        }
        // per FX dimension: R bytes
        out += ",\"fx_r_dim\":[";
        for f in 0..fx::NFX {
            let b: usize = rdir.vals[f].iter().map(|x| x.2 - x.1).sum();
            out += &format!("{}{}", if f > 0 { "," } else { "" }, b);
        }
        out += "]";
        out += &format!(",\"fx_ms\":[{}],\"seal_ms\":[{}],\"sum_ms\":{sum_ms:.2}", fmt_list(&fx_ms), fmt_list(&seal_ms));
        // lookups
        out += ",\"lookup\":{";
        for (i, (d, v)) in FILTERS.iter().enumerate() {
            let f = fx::fx_index(*d).unwrap();
            let b = rdir.vals[f].iter().find(|x| x.0 == v.as_bytes()).map_or(0, |x| x.2 - x.1);
            out += &format!("{}\"{}={}\":{}", if i > 0 { "," } else { "" }, event::DIM_NAMES[*d], v, b);
        }
        out += "}";
        // block skipping
        out += ",\"skip\":{";
        for (i, (d, v)) in FILTERS.iter().enumerate() {
            let shard_hit = shards.iter().filter(|sh| contains(sh, *d, v.as_bytes(), 0, sh.n as usize)).count();
            let (b_hash, nb) = blocks(&shards, *d, v.as_bytes(), None);
            let (b_country, _) = blocks(&shards, *d, v.as_bytes(), Some(dim::COUNTRY));
            let (b_entry, _) = blocks(&shards, *d, v.as_bytes(), Some(dim::PATH));
            out += &format!(
                "{}\"{}={}\":{{\"shards\":{shard_hit},\"blocks\":{nb},\"hash\":{b_hash},\"by_country\":{b_country},\"by_first_path\":{b_entry}}}",
                if i > 0 { "," } else { "" },
                event::DIM_NAMES[*d],
                v
            );
        }
        out += "}";
        // per-block encodings: path codes as Frequency (top-15 4-bit + exceptions) vs bit-packing
        let pd = &whole.dims[dim::PATH];
        let mut cnt = vec![0u32; pd.dict.len()];
        for &c in &pd.codes {
            cnt[c as usize] += 1;
        }
        let mut top: Vec<u32> = (0..cnt.len() as u32).collect();
        top.sort_by_key(|&c| std::cmp::Reverse(cnt[c as usize]));
        let top15: u64 = top.iter().take(15).map(|&c| cnt[c as usize] as u64).sum();
        let exc = pd.codes.len() as u64 - top15;
        let packed = enc::packed_len(pd.codes.len(), pd.width as usize) as u64;
        let freq = (pd.codes.len() as u64 * 4).div_ceil(8) + exc * (pd.width as u64).div_ceil(8).max(2);
        out += &format!(",\"path_codes\":{{\"packed\":{packed},\"freq15\":{freq},\"top15_share\":{:.3}}}", top15 as f64 / pd.codes.len() as f64);
        out += "}";
        println!("{out}");
    }
}

fn fmt_list(v: &[f64]) -> String {
    v.iter().map(|x| format!("{x:.2}")).collect::<Vec<_>>().join(",")
}

fn code_of(d: &Day, dm: usize, v: &[u8]) -> Option<u32> {
    d.dims[dm].dict.iter().position(|x| *x == v).map(|x| x as u32)
}

fn contains(d: &Day, dm: usize, v: &[u8], r0: usize, r1: usize) -> bool {
    let Some(c) = code_of(d, dm, v) else { return false };
    (0..d.nusers as usize).any(|u| {
        let (a, b) = (d.user_start[u] as usize, d.user_start[u + 1] as usize);
        (a.max(r0)..b.min(r1)).any(|r| d.code(dm, r, u) == c)
    })
}

/// Blocks of 1,024 rows (whole visitors) that contain the value, with visitors in hash order or sorted
/// by a per-visitor key (the visitor's first value of `by`).
fn blocks(shards: &[Day], dm: usize, v: &[u8], by: Option<usize>) -> (usize, usize) {
    let (mut hit, mut n) = (0, 0);
    for d in shards {
        let c = code_of(d, dm, v);
        let mut order: Vec<usize> = (0..d.nusers as usize).collect();
        if let Some(b) = by {
            order.sort_by_key(|&u| d.dims[b].dict[d.code(b, d.user_start[u] as usize, u) as usize]);
        }
        let (mut rows, mut has) = (0usize, false);
        for &u in &order {
            let (a, b) = (d.user_start[u] as usize, d.user_start[u + 1] as usize);
            has |= c.is_some_and(|c| (a..b).any(|r| d.code(dm, r, u) == c));
            rows += b - a;
            if rows >= 1024 {
                n += 1;
                hit += has as usize;
                rows = 0;
                has = false;
            }
        }
        if rows > 0 {
            n += 1;
            hit += has as usize;
        }
    }
    (hit, n)
}
