//! Integer column encodings of format v3 (Go: enc.go). Self-describing first byte:
//! const, fixed (for zstd), bit-packed, RLE. All decoders are total.

use crate::varint::{put_uvarint, uvarint};

pub const ENC_CONST: u8 = 0;
pub const ENC_FIXED: u8 = 1;
pub const ENC_BITS: u8 = 2;
pub const ENC_RLE: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Codec {
    FixedZstd = 0,
    Packed = 1,
    PackedZstd = 2,
}

impl Codec {
    pub fn from_u8(x: u8) -> Codec {
        match x {
            0 => Codec::FixedZstd,
            2 => Codec::PackedZstd,
            _ => Codec::Packed,
        }
    }
}

#[derive(Debug)]
pub struct EncError;

#[inline]
fn bit_width32(x: u32) -> usize {
    32 - x.leading_zeros() as usize
}
#[inline]
fn bit_width64(x: u64) -> usize {
    64 - x.leading_zeros() as usize
}
#[inline]
pub fn packed_len(n: usize, w: usize) -> usize {
    (n * w + 7) / 8
}
/// 1<<w - 1 without Rust's shift overflow (Go yields all ones for w = 64).
#[inline]
fn mask64(w: usize) -> u64 {
    if w >= 64 {
        u64::MAX
    } else {
        (1u64 << w) - 1
    }
}

pub fn append_packed(b: &mut Vec<u8>, vals: &[u32], base: u32, w: usize) {
    if w == 0 {
        return;
    }
    let mut acc: u64 = 0;
    let mut nb = 0usize;
    for &v in vals {
        acc |= (v.wrapping_sub(base) as u64) << nb;
        nb += w;
        while nb >= 8 {
            b.push(acc as u8);
            acc >>= 8;
            nb -= 8;
        }
    }
    if nb > 0 {
        b.push(acc as u8);
    }
}

fn append_packed64(b: &mut Vec<u8>, vals: &[u64], w: usize) {
    if w == 0 {
        return;
    }
    let mut acc: u64 = 0;
    let mut nb = 0usize;
    for &v in vals {
        let mut rem = w;
        let mut sh = 0usize;
        while rem > 0 {
            let mut take = rem.min(64 - nb);
            if nb == 64 {
                take = 0;
            }
            let shifted = if sh >= 64 { 0 } else { v >> sh };
            acc |= if nb >= 64 { 0 } else { shifted << nb };
            if take == 64 {
                nb = 64;
            } else {
                acc &= mask64(nb + take);
                nb += take;
            }
            rem -= take;
            sh += take;
            while nb >= 8 {
                b.push(acc as u8);
                acc >>= 8;
                nb -= 8;
            }
        }
    }
    if nb > 0 {
        b.push(acc as u8);
    }
}

/// Encodes one column.
pub fn encode_u32s(b: &mut Vec<u8>, vals: &[u32], c: Codec) {
    if vals.is_empty() {
        b.push(ENC_CONST);
        put_uvarint(b, 0);
        return;
    }
    let (mut lo, mut hi) = (vals[0], vals[0]);
    let mut runs = 1usize;
    let (mut max_run, mut cur) = (1u32, 1u32);
    for i in 1..vals.len() {
        let v = vals[i];
        lo = lo.min(v);
        hi = hi.max(v);
        if v != vals[i - 1] {
            runs += 1;
            cur = 0;
        }
        cur += 1;
        max_run = max_run.max(cur);
    }
    if lo == hi {
        b.push(ENC_CONST);
        put_uvarint(b, lo as u64);
        return;
    }
    if c == Codec::FixedZstd {
        b.push(ENC_FIXED);
        if hi < 1 << 16 {
            b.push(2);
            for &v in vals {
                b.extend_from_slice(&(v as u16).to_le_bytes());
            }
            return;
        }
        b.push(4);
        for &v in vals {
            b.extend_from_slice(&v.to_le_bytes());
        }
        return;
    }
    let w = bit_width32(hi - lo);
    let wr = bit_width32(max_run);
    let plain = packed_len(vals.len(), w);
    let rle = packed_len(runs, w) + packed_len(runs, wr);
    if rle * 2 < plain {
        append_rle(b, vals, lo, w, wr, runs);
        return;
    }
    b.push(ENC_BITS);
    put_uvarint(b, lo as u64);
    b.push(w as u8);
    append_packed(b, vals, lo, w);
}

fn append_rle(b: &mut Vec<u8>, vals: &[u32], lo: u32, w: usize, wr: usize, runs: usize) {
    b.push(ENC_RLE);
    put_uvarint(b, runs as u64);
    put_uvarint(b, lo as u64);
    b.push(w as u8);
    b.push(wr as u8);
    let mut rv = Vec::with_capacity(runs);
    let mut rl = Vec::with_capacity(runs);
    let mut i = 0;
    while i < vals.len() {
        let mut j = i + 1;
        while j < vals.len() && vals[j] == vals[i] {
            j += 1;
        }
        rv.push(vals[i]);
        rl.push((j - i) as u32);
        i = j;
    }
    append_packed(b, &rv, lo, w);
    append_packed(b, &rl, 0, wr);
}

/// Fills out from an encoded column. The input may be any bytes.
pub fn decode_u32s(src: &[u8], out: &mut [u32]) -> Result<(), EncError> {
    if src.is_empty() {
        return Err(EncError);
    }
    match src[0] {
        ENC_CONST => {
            let (v, k) = uvarint(&src[1..]);
            if k <= 0 || v > u32::MAX as u64 || 1 + k as usize != src.len() {
                return Err(EncError);
            }
            out.fill(v as u32);
            Ok(())
        }
        ENC_FIXED => {
            if src.len() < 2 {
                return Err(EncError);
            }
            let w = src[1] as usize;
            let p = &src[2..];
            if (w != 2 && w != 4) || p.len() != w * out.len() {
                return Err(EncError);
            }
            if w == 2 {
                for (o, c) in out.iter_mut().zip(p.chunks_exact(2)) {
                    *o = u16::from_le_bytes([c[0], c[1]]) as u32;
                }
            } else {
                for (o, c) in out.iter_mut().zip(p.chunks_exact(4)) {
                    *o = u32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                }
            }
            Ok(())
        }
        ENC_BITS => {
            let (base, k) = uvarint(&src[1..]);
            if k <= 0 || base > u32::MAX as u64 || 1 + k as usize >= src.len() {
                return Err(EncError);
            }
            let k = k as usize;
            let w = src[1 + k] as usize;
            let p = &src[2 + k..];
            if w > 32 || p.len() != packed_len(out.len(), w) {
                return Err(EncError);
            }
            unpack32(out, p, w, base as u32);
            Ok(())
        }
        ENC_RLE => decode_rle(&src[1..], out),
        _ => Err(EncError),
    }
}

#[inline]
fn load64(p: &[u8], off: usize) -> u64 {
    if off + 8 <= p.len() {
        u64::from_le_bytes(p[off..off + 8].try_into().unwrap())
    } else {
        let mut v = 0u64;
        let mut i = 0;
        while off + i < p.len() && i < 8 {
            v |= (p[off + i] as u64) << (8 * i);
            i += 1;
        }
        v
    }
}

/// decode_u32s when only the listed rows (ascending) will be read. Returns the largest value
/// among those rows.
pub fn decode_u32s_at(src: &[u8], out: &mut [u32], rows: &[u32]) -> Result<u32, EncError> {
    if !src.is_empty() && src[0] == ENC_BITS {
        let (base, k) = uvarint(&src[1..]);
        if k <= 0 || base > u32::MAX as u64 || 1 + k as usize >= src.len() {
            return Err(EncError);
        }
        let k = k as usize;
        let w = src[1 + k] as usize;
        let p = &src[2 + k..];
        if w > 32 || p.len() != packed_len(out.len(), w) {
            return Err(EncError);
        }
        let mask = mask64(w);
        let mut m = 0u32;
        for &r in rows {
            let bit = r as usize * w;
            let v = load64(p, bit >> 3);
            let x = (((v >> (bit & 7)) & mask) as u32).wrapping_add(base as u32);
            out[r as usize] = x;
            m = m.max(x);
        }
        return Ok(m);
    }
    decode_u32s(src, out)?;
    Ok(max_u32(out))
}

fn decode_rle(src: &[u8], out: &mut [u32]) -> Result<(), EncError> {
    let (runs, k) = uvarint(src);
    if k <= 0 || runs > out.len() as u64 {
        return Err(EncError);
    }
    let src = &src[k as usize..];
    let (base, k) = uvarint(src);
    if k <= 0 || base > u32::MAX as u64 || src.len() < k as usize + 2 {
        return Err(EncError);
    }
    let k = k as usize;
    let (w, wr) = (src[k] as usize, src[k + 1] as usize);
    let src = &src[k + 2..];
    if w > 32 || wr > 32 {
        return Err(EncError);
    }
    let runs = runs as usize;
    let (nv, nl) = (packed_len(runs, w), packed_len(runs, wr));
    if src.len() != nv + nl {
        return Err(EncError);
    }
    let mut vp = BitReader { b: &src[..nv], pos: 0 };
    let mut lp = BitReader { b: &src[nv..], pos: 0 };
    let mut pos = 0usize;
    for _ in 0..runs {
        let v = vp.read(w).wrapping_add(base as u32);
        let l = lp.read(wr) as usize;
        if l == 0 || l > out.len() - pos {
            return Err(EncError);
        }
        out[pos..pos + l].fill(v);
        pos += l;
    }
    if pos != out.len() {
        return Err(EncError);
    }
    Ok(())
}

struct BitReader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl BitReader<'_> {
    #[inline]
    fn read(&mut self, w: usize) -> u32 {
        let v = load64(self.b, self.pos >> 3) >> (self.pos & 7);
        self.pos += w;
        (v & mask64(w)) as u32
    }
}

/// Encodes non-negative 64-bit values (time offsets): constant or bit-packed.
pub fn encode_u64s(b: &mut Vec<u8>, vals: &[u64]) {
    if vals.is_empty() {
        b.push(ENC_CONST);
        put_uvarint(b, 0);
        return;
    }
    let (mut lo, mut hi) = (vals[0], vals[0]);
    for &v in &vals[1..] {
        lo = lo.min(v);
        hi = hi.max(v);
    }
    if lo == hi {
        b.push(ENC_CONST);
        put_uvarint(b, lo);
        return;
    }
    b.push(ENC_BITS);
    put_uvarint(b, lo);
    let w = bit_width64(hi - lo);
    b.push(w as u8);
    let tmp: Vec<u64> = vals.iter().map(|v| v.wrapping_sub(lo)).collect();
    append_packed64(b, &tmp, w);
}

pub fn decode_u64s(src: &[u8], out: &mut [u64]) -> Result<(), EncError> {
    if src.is_empty() {
        return Err(EncError);
    }
    match src[0] {
        ENC_CONST => {
            let (v, k) = uvarint(&src[1..]);
            if k <= 0 || 1 + k as usize != src.len() {
                return Err(EncError);
            }
            out.fill(v);
            Ok(())
        }
        ENC_BITS => {
            let (base, k) = uvarint(&src[1..]);
            if k <= 0 || 1 + k as usize >= src.len() {
                return Err(EncError);
            }
            let k = k as usize;
            let w = src[1 + k] as usize;
            let p = &src[2 + k..];
            if w > 56 || p.len() != packed_len(out.len(), w) {
                return Err(EncError);
            }
            unpack64(out, p, w, base);
            Ok(())
        }
        _ => Err(EncError),
    }
}

/// The bit-unpacking kernel: LSB-first w-bit values plus base. p.len() == packed_len(n, w).
pub fn unpack32(out: &mut [u32], p: &[u8], w: usize, base: u32) {
    if w == 0 {
        out.fill(base);
        return;
    }
    #[cfg(all(feature = "simd", target_arch = "x86_64"))]
    if w <= 25 && std::arch::is_x86_feature_detected!("avx2") {
        // SAFETY: AVX2 is present (checked at run time).
        let i = unsafe { avx2::unpack(out, p, w, base) };
        return unpack32_tail(out, p, w, base, i);
    }
    unpack32_tail(out, p, w, base, 0)
}

#[inline]
fn unpack32_tail(out: &mut [u32], p: &[u8], w: usize, base: u32, i: usize) {
    #[cfg(feature = "widths")]
    {
        macro_rules! by_width {
            ($($n:literal)*) => {
                match w {
                    $($n => return unpack32_w::<$n>(out, p, base, i),)*
                    _ => {}
                }
            };
        }
        by_width!(1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32);
    }
    unpack32_scalar(out, p, w, base, i)
}

/// Stage B (feature widths): unpack32_scalar monomorphized per bit width. With W a constant the
/// values per 8-byte load, the mask and every shift are constants, so LLVM unrolls the inner loop.
#[cfg(feature = "widths")]
fn unpack32_w<const W: usize>(out: &mut [u32], p: &[u8], base: u32, mut i: usize) {
    let mask: u64 = if W >= 64 { !0 } else { (1u64 << W) - 1 };
    let per: usize = 57 / W;
    let n = out.len();
    let mut bit = i * W;
    while i + per <= n {
        let off = bit >> 3;
        if off + 8 > p.len() {
            break;
        }
        let mut v = u64::from_le_bytes(p[off..off + 8].try_into().unwrap()) >> (bit & 7);
        for o in &mut out[i..i + per] {
            *o = ((v & mask) as u32).wrapping_add(base);
            v >>= W;
        }
        i += per;
        bit += per * W;
    }
    while i < n {
        let v = load64(p, bit >> 3);
        out[i] = (((v >> (bit & 7)) & mask) as u32).wrapping_add(base);
        bit += W;
        i += 1;
    }
}

/// Stage B: Go's GOEXPERIMENT=simd unpacker (enc_simd_amd64.go) with std::arch and run-time
/// dispatch. Each group of 8 values starts on a byte: two 16-byte loads (values 0-3 and 4-7), a
/// per-lane byte shuffle gathering 4 bytes per value, a variable shift, a mask and the base.
#[cfg(all(feature = "simd", target_arch = "x86_64"))]
mod avx2 {
    use std::arch::x86_64::*;
    use std::sync::OnceLock;

    struct Tab {
        shuf: [i8; 32],
        sh: [u32; 8],
        mk: [u32; 8],
    }

    fn tables() -> &'static [Tab; 26] {
        static T: OnceLock<[Tab; 26]> = OnceLock::new();
        T.get_or_init(|| {
            std::array::from_fn(|w| {
                let mut t = Tab { shuf: [0; 32], sh: [0; 8], mk: [0; 8] };
                if w == 0 {
                    return t;
                }
                for j in 0..8 {
                    let lane = j / 4;
                    let bit = j * w;
                    let from = if lane == 1 { (4 * w) / 8 } else { 0 };
                    let b = bit / 8 - from;
                    t.sh[j] = (bit % 8) as u32;
                    t.mk[j] = ((1u64 << w) - 1) as u32;
                    for k in 0..4 {
                        t.shuf[j * 4 + k] = (b + k) as i8;
                    }
                }
                t
            })
        })
    }

    /// Unpacks whole groups of 8 while 16-byte loads stay in bounds; returns how many values it
    /// wrote (the scalar loop does the rest).
    #[target_feature(enable = "avx2")]
    pub unsafe fn unpack(out: &mut [u32], p: &[u8], w: usize, base: u32) -> usize {
        let t = &tables()[w];
        let shuf = _mm256_loadu_si256(t.shuf.as_ptr() as *const __m256i);
        let sh = _mm256_loadu_si256(t.sh.as_ptr() as *const __m256i);
        let mk = _mm256_loadu_si256(t.mk.as_ptr() as *const __m256i);
        let bv = _mm256_set1_epi32(base as i32);
        let hi = w / 2;
        let (mut i, mut off) = (0usize, 0usize);
        while i + 8 <= out.len() && off + hi + 16 <= p.len() {
            let lo = _mm_loadu_si128(p.as_ptr().add(off) as *const __m128i);
            let h = _mm_loadu_si128(p.as_ptr().add(off + hi) as *const __m128i);
            let v = _mm256_set_m128i(h, lo);
            let x = _mm256_add_epi32(_mm256_and_si256(_mm256_srlv_epi32(_mm256_shuffle_epi8(v, shuf), sh), mk), bv);
            _mm256_storeu_si256(out.as_mut_ptr().add(i) as *mut __m256i, x);
            i += 8;
            off += w;
        }
        i
    }
}

/// Go's unpack32Go: an unaligned 8-byte load gives several values at once.
pub fn unpack32_scalar(out: &mut [u32], p: &[u8], w: usize, base: u32, mut i: usize) {
    let mask = mask64(w);
    let n = out.len();
    let mut bit = i * w;
    let per = 57 / w;
    while i + per <= n {
        let off = bit >> 3;
        if off + 8 > p.len() {
            break;
        }
        let mut v = u64::from_le_bytes(p[off..off + 8].try_into().unwrap()) >> (bit & 7);
        for o in &mut out[i..i + per] {
            *o = ((v & mask) as u32).wrapping_add(base);
            v >>= w;
        }
        i += per;
        bit += per * w;
    }
    while i < n {
        let v = load64(p, bit >> 3);
        out[i] = (((v >> (bit & 7)) & mask) as u32).wrapping_add(base);
        bit += w;
        i += 1;
    }
}

/// unpack32 for w <= 56.
pub fn unpack64(out: &mut [u64], p: &[u8], w: usize, base: u64) {
    if w == 0 {
        out.fill(base);
        return;
    }
    let mask = mask64(w);
    let mut bit = 0usize;
    for o in out.iter_mut() {
        let v = load64(p, bit >> 3);
        *o = ((v >> (bit & 7)) & mask).wrapping_add(base);
        bit += w;
    }
}

#[inline]
pub fn max_u32(v: &[u32]) -> u32 {
    v.iter().copied().max().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The dispatched unpacker equals the scalar one for every width, length and base.
    #[test]
    fn unpack_matches_scalar() {
        let mut seed = 7u64;
        for w in 1..=32usize {
            for n in [0usize, 1, 7, 8, 9, 15, 16, 17, 63, 64, 65, 200, 1000] {
                let vals: Vec<u64> = (0..n)
                    .map(|_| {
                        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                        (seed >> 11) & mask64(w)
                    })
                    .collect();
                let mut p = vec![0u8; packed_len(n, w)];
                for (i, &v) in vals.iter().enumerate() {
                    for b in 0..w {
                        if v >> b & 1 == 1 {
                            let bit = i * w + b;
                            p[bit / 8] |= 1 << (bit % 8);
                        }
                    }
                }
                let base = 12345u32;
                let mut a = vec![0u32; n];
                let mut s = vec![0u32; n];
                unpack32(&mut a, &p, w, base);
                unpack32_scalar(&mut s, &p, w, base, 0);
                assert_eq!(a, s, "w={w} n={n}");
                let want: Vec<u32> = vals.iter().map(|&v| (v as u32).wrapping_add(base)).collect();
                assert_eq!(s, want, "w={w} n={n}");
            }
        }
    }

    /// Sparse decode (Go's TestUnpackKernels, decodeU32sAt part): every width and length, with and
    /// without a base, every third row; the returned maximum is what the scan checks against the
    /// dictionary (Go's TestSparseDecodeChecksCodes covers that end to end).
    #[test]
    fn sparse_decode_matches() {
        let mut seed = 9u64;
        for w in 1..=32usize {
            for n in [1usize, 2, 7, 8, 9, 15, 16, 17, 63, 64, 65, 1000] {
                let vals: Vec<u32> = (0..n)
                    .map(|_| {
                        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                        ((seed >> 11) & mask64(w)) as u32
                    })
                    .collect();
                for base in [0u32, 5] {
                    let mut src = vec![ENC_BITS];
                    crate::varint::put_uvarint(&mut src, base as u64);
                    src.push(w as u8);
                    append_packed(&mut src, &vals, 0, w);
                    let rows: Vec<u32> = (0..n as u32).step_by(3).collect();
                    let mut got = vec![0u32; n];
                    let m = decode_u32s_at(&src, &mut got, &rows).unwrap();
                    let mut want_m = 0;
                    for &r in &rows {
                        let want = vals[r as usize].wrapping_add(base);
                        assert_eq!(got[r as usize], want, "w={w} n={n} base={base} row {r}");
                        want_m = want_m.max(want);
                    }
                    assert_eq!(m, want_m, "w={w} n={n} base={base}: maximum");
                }
            }
        }
    }

    #[test]
    fn roundtrip_codecs() {
        let cols: Vec<Vec<u32>> = vec![
            vec![],
            vec![5; 100],
            (0..1000).map(|i| i % 7).collect(),
            (0..1000).map(|i| i / 100).collect(),
            (0..1000u32).map(|i| i.wrapping_mul(2654435761) >> 3).collect(),
            vec![0, u32::MAX, 3],
        ];
        for c in [Codec::FixedZstd, Codec::Packed, Codec::PackedZstd] {
            for v in &cols {
                let mut b = vec![];
                encode_u32s(&mut b, v, c);
                let mut out = vec![0; v.len()];
                decode_u32s(&b, &mut out).unwrap();
                assert_eq!(&out, v);
            }
        }
        let v64: Vec<u64> = (0..777).map(|i| (i as u64 * 1_000_003) % 86_400_000_000).collect();
        let mut b = vec![];
        encode_u64s(&mut b, &v64);
        let mut out = vec![0; v64.len()];
        decode_u64s(&b, &mut out).unwrap();
        assert_eq!(out, v64);
    }
}
