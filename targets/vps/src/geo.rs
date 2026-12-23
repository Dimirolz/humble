//! Where an address is, without asking anybody: a packed copy of DB-IP's free country list and the networks of clouds
//! and hosting companies (geo/pack.mjs). With a file `geo.mmdb` in the data directory (DB-IP City Lite, GeoLite2 City or
//! any database of that format) country and city come from it.
use crate::js::J;
use std::fs::File;
use std::net::IpAddr;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::OnceLock;

static COUNTRY: List = List::new(include_bytes!("../geo/country.bin"));
static NET: List = List::new(include_bytes!("../geo/net.bin"));

/// A packed list. Each block of 1,024 networks is unpacked when an address first falls into it, and stays: unpacking it
/// for every page view was the most expensive part of a view. All of COUNTRY takes about 6 MB, its IPv4 part 2.
struct List {
    b: &'static [u8],
    blocks: OnceLock<Vec<OnceLock<Option<Block>>>>,
}
/// sorted first addresses, as steps from the block's first one, and their values
struct Block {
    at: Steps,
    values: Vec<u8>,
}
enum Steps {
    V4(Vec<u32>),
    V6(Vec<u64>),
}
fn u32_at(b: &[u8], p: usize) -> usize {
    u32::from_le_bytes(b[p..p + 4].try_into().unwrap()) as usize
}
impl List {
    const fn new(b: &'static [u8]) -> List {
        List { b, blocks: OnceLock::new() }
    }
    /// the value of the network that covers the address
    fn lookup(&self, ip: IpAddr) -> Option<&[u8]> {
        let b = self.b;
        let (width, n4, n6) = (b[5] as usize, u32_at(b, 8), u32_at(b, 12));
        let (key, base, step, n) = match ip.to_canonical() {
            IpAddr::V4(a) => (u32::from(a) as u64, 16, 8, n4),
            IpAddr::V6(a) => ((u128::from(a) >> 64) as u64, 16 + n4 * 8, 12, n6),
        };
        let first = |i: usize| {
            let p = base + i * step;
            if step == 8 { u32_at(b, p) as u64 } else { u64::from_le_bytes(b[p..p + 8].try_into().unwrap()) }
        };
        let (mut lo, mut hi) = (0, n);
        while hi - lo > 1 {
            let mid = (lo + hi) / 2;
            if first(mid) <= key { lo = mid } else { hi = mid }
        }
        let blocks = self.blocks.get_or_init(|| (0..n4 + n6).map(|_| OnceLock::new()).collect());
        let block = blocks[if step == 8 { lo } else { n4 + lo }].get_or_init(|| {
            // the offset after this block's: the next entry's, the first IPv6 one's, or the end
            let off = |i: usize| u32_at(b, base + i * step + step - 4);
            let end = if lo + 1 < n { off(lo + 1) } else if step == 8 && n6 > 0 { u32_at(b, base + n4 * 8 + 8) } else { u32_at(b, 16 + n4 * 8 + n6 * 12) };
            Block::unpack(&b[off(lo)..end], step == 8)
        });
        let (block, d) = (block.as_ref()?, key - first(lo));
        let after = match &block.at {
            Steps::V4(v) => v.partition_point(|x| *x as u64 <= d),
            Steps::V6(v) => v.partition_point(|x| *x <= d),
        };
        let hit = after.saturating_sub(1);
        block.values.get(hit * width..(hit + 1) * width)
    }
}
impl Block {
    fn unpack(b: &[u8], v4: bool) -> Option<Block> {
        let raw = miniz_oxide::inflate::decompress_to_vec(b).ok()?;
        let (mut p, mut at) = (2, 0);
        let steps = (0..u16::from_le_bytes([raw[0], raw[1]])).map(|_| {
            let mut shift = 0;
            loop {
                let c = raw[p];
                p += 1;
                at += ((c & 127) as u64) << shift;
                shift += 7;
                if c < 128 { break at }
            }
        });
        let at = if v4 { Steps::V4(steps.map(|x| x as u32).collect()) } else { Steps::V6(steps.collect()) };
        Some(Block { at, values: raw[p..].to_vec() })
    }
}

pub struct Geo {
    db: Option<Mmdb>,
}
impl Geo {
    pub fn open(data: &Path) -> Result<Geo, String> {
        let p = data.join("geo.mmdb");
        let db = if p.exists() { Some(Mmdb::open(&p).ok_or_else(|| format!("{}: not a database this program can read", p.display()))?) } else { None };
        Ok(Geo { db })
    }
    /// (ISO country code, city); "" = unknown
    pub fn place(&self, ip: IpAddr) -> (String, String) {
        if let Some(j) = self.db.as_ref().map(|d| d.lookup(ip).unwrap_or(J::Null)) {
            let c = j.get("country").or(j.get("registered_country")).map_or("", |c| c.s("iso_code"));
            let city = j.get("city").and_then(|c| c.get("names")).map_or("", |n| n.s("en"));
            // some free databases have flat records
            let c = if c.is_empty() { j.s("country_code") } else { c };
            let city = if city.is_empty() { j.s("city") } else { city };
            return (c.into(), city.into());
        }
        let c = COUNTRY.lookup(ip).filter(|v| v[0] != 0).and_then(|v| std::str::from_utf8(v).ok());
        (c.unwrap_or("").into(), String::new())
    }
}
/// is a hit from this address a bot by its network alone? mode: cloud, strict or off
pub fn bot_network(mode: &str, ip: IpAddr) -> bool {
    mode != "off" && NET.lookup(ip).is_some_and(|v| v[0] == 1 || (v[0] == 2 && mode == "strict"))
}

/// A reader of the MaxMind DB format 2.0, as much of it as a lookup needs. Reads from the file as it goes, so a
/// 100 MB database costs no memory.
struct Mmdb {
    f: File,
    nodes: usize,
    bits: usize,
    v6: bool,
    /// where the data section starts
    data: u64,
}
impl Mmdb {
    fn open(p: &Path) -> Option<Mmdb> {
        let f = File::open(p).ok()?;
        let len = f.metadata().ok()?.len();
        let from = len.saturating_sub(128 << 10);
        let mut b = vec![0; (len - from) as usize];
        f.read_exact_at(&mut b, from).ok()?;
        let mark = b"\xab\xcd\xefMaxMind.com";
        let at = b.windows(mark.len()).rposition(|w| w == mark)? + mark.len();
        let mut d = Mmdb { f, nodes: 0, bits: 0, v6: false, data: from + at as u64 };
        let m = d.value(&mut 0, 0)?;
        (d.nodes, d.bits, d.v6) = (m.i("node_count") as usize, m.i("record_size") as usize, m.i("ip_version") == 6);
        d.data = (d.nodes * d.bits / 4) as u64 + 16;
        ([24, 28, 32].contains(&d.bits) && d.nodes > 0 && d.data < len).then_some(d)
    }
    fn bytes(&self, at: &mut u64, n: usize) -> Option<Vec<u8>> {
        let mut b = vec![0; n];
        self.f.read_exact_at(&mut b, self.data + *at).ok()?;
        *at += n as u64;
        Some(b)
    }
    fn lookup(&self, ip: IpAddr) -> Option<J> {
        let (key, len) = match (ip.to_canonical(), self.v6) {
            (IpAddr::V4(a), false) => ((u32::from(a) as u128) << 96, 32),
            (IpAddr::V4(a), true) => (u32::from(a) as u128, 128),
            (IpAddr::V6(a), true) => (u128::from(a), 128),
            _ => return None,
        };
        let mut node = 0;
        for i in 0..len {
            if node >= self.nodes { break }
            let mut b = vec![0; self.bits / 4];
            self.f.read_exact_at(&mut b, (node * self.bits / 4) as u64).ok()?;
            let right = key >> (127 - i) & 1 == 1;
            let be = |s: &[u8]| s.iter().fold(0, |a, x| a << 8 | *x as usize);
            node = match (self.bits, right) {
                (28, false) => be(&b[..3]) | (b[3] as usize >> 4) << 24,
                (28, true) => be(&b[4..7]) | (b[3] as usize & 15) << 24,
                (_, r) => be(if r { &b[self.bits / 8..] } else { &b[..self.bits / 8] }),
            };
        }
        if node <= self.nodes { return None }
        self.value(&mut ((node - self.nodes - 16) as u64), 0)
    }
    /// decodes the value at `at` (relative to the data section)
    fn value(&self, at: &mut u64, depth: u32) -> Option<J> {
        if depth > 16 { return None }
        let c = self.bytes(at, 1)?[0];
        let mut kind = c >> 5;
        if kind == 1 {
            let n = (c >> 3 & 3) as usize;
            let b = self.bytes(at, n + 1)?;
            let v = b.iter().fold(if n == 3 { 0 } else { (c & 7) as u64 }, |a, x| a << 8 | *x as u64);
            return self.value(&mut (v + [0, 2048, 526_336, 0][n]), depth + 1);
        }
        if kind == 0 { kind = self.bytes(at, 1)?[0] + 7 }
        let mut n = (c & 31) as usize;
        if n >= 29 && kind != 14 {
            let k = n - 28;
            n = self.bytes(at, k)?.iter().fold(0, |a, x| a << 8 | *x as usize) + [29, 285, 65_821][k - 1];
        }
        Some(match kind {
            2 => J::Str(String::from_utf8(self.bytes(at, n)?).ok()?),
            3 => J::Num(f64::from_be_bytes(self.bytes(at, 8)?.try_into().ok()?)),
            7 => {
                let mut o = Vec::new();
                for _ in 0..n {
                    let J::Str(k) = self.value(at, depth + 1)? else { return None };
                    o.push((k, self.value(at, depth + 1)?));
                }
                J::Obj(o)
            }
            11 => J::Arr((0..n).map(|_| self.value(at, depth + 1)).collect::<Option<_>>()?),
            14 => J::Bool(n > 0),
            15 => J::Num(f32::from_be_bytes(self.bytes(at, 4)?.try_into().ok()?) as f64),
            5 | 6 | 8 | 9 | 10 => J::Num(self.bytes(at, n)?.iter().fold(0.0, |a, x| a * 256.0 + *x as f64)),
            _ => {
                self.bytes(at, n)?;
                J::Null
            }
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn known_addresses() {
        let g = Geo { db: None };
        let c = |s: &str| g.place(s.parse().unwrap()).0;
        assert_eq!((&c("8.8.8.8")[..], &c("2a01:4f8::1")[..], &c("::ffff:8.8.8.8")[..]), ("US", "DE", "US"));
        for s in ["127.0.0.1", "10.0.0.1", "0.0.0.0", "255.255.255.255", "::1", "ffff:ffff:ffff:ffff::1"] {
            assert_eq!(c(s), "", "{s}");
        }
        let b = |m: &str, s: &str| bot_network(m, s.parse().unwrap());
        assert!(b("cloud", "3.5.140.1") && !b("off", "3.5.140.1") && !b("cloud", "2a01:4f8::1") && b("strict", "2a01:4f8::1") && !b("strict", "8.8.8.8"));
    }
}
