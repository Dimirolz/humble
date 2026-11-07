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
    unpack32_scalar(out, p, w, base, 0)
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
