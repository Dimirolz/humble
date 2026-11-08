//! Varints and bit-packing (the integer encodings of part format v3, as in the Zig core's enc.zig).
//! Every decoder is total: arbitrary bytes give an error or values, never a panic.
//!
//! Bit-unpacking is specialized per width with const generics (`unpack_w::<W>`), the Rust spelling
//! of Zig's `inline 1...32` switch (from spikes/kernels-rust-zigstyle): a group of 8 values of
//! width W is exactly W bytes, so every byte offset and shift in a group is a constant.
use crate::{Error, Result};
use alloc::vec::Vec;

pub fn put_uvarint(b: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        b.push(v as u8 | 0x80);
        v >>= 7;
    }
    b.push(v as u8);
}

pub fn put_varint(b: &mut Vec<u8>, v: i64) {
    let ux = (v << 1) as u64;
    put_uvarint(b, if v < 0 { !ux } else { ux });
}

pub fn put_str(b: &mut Vec<u8>, s: &[u8]) {
    put_uvarint(b, s.len() as u64);
    b.extend_from_slice(s);
}

/// Go's binary.Uvarint: at most 10 bytes, the 10th at most 1.
#[inline]
pub fn uvarint(b: &[u8], pos: &mut usize) -> Result<u64> {
    let mut x: u64 = 0;
    let mut s: u32 = 0;
    for i in 0..10 {
        let c = *b.get(*pos + i).ok_or(Error::BadEncoding)?;
        if c < 0x80 {
            if i == 9 && c > 1 {
                return Err(Error::BadEncoding);
            }
            *pos += i + 1;
            return Ok(x | (c as u64) << s);
        }
        x |= ((c & 0x7f) as u64) << s;
        s += 7;
    }
    Err(Error::BadEncoding)
}

pub fn varint(b: &[u8], pos: &mut usize) -> Result<i64> {
    let ux = uvarint(b, pos)?;
    let x = (ux >> 1) as i64;
    Ok(if ux & 1 != 0 { !x } else { x })
}

pub fn uvarint32(b: &[u8], pos: &mut usize) -> Result<u32> {
    let v = uvarint(b, pos)?;
    u32::try_from(v).map_err(|_| Error::BadEncoding)
}

pub fn str<'a>(b: &'a [u8], pos: &mut usize) -> Result<&'a [u8]> {
    let n = uvarint(b, pos)?;
    if n > (b.len() - *pos) as u64 {
        return Err(Error::BadEncoding);
    }
    let s = &b[*pos..*pos + n as usize];
    *pos += n as usize;
    Ok(s)
}

/// Bits needed for codes 0..n-1 (0 when n <= 1).
pub fn width_for(n: usize) -> u8 {
    if n <= 1 {
        return 0;
    }
    (64 - ((n - 1) as u64).leading_zeros()) as u8
}

pub fn packed_len(n: usize, w: usize) -> usize {
    (n * w + 7) / 8
}

/// Appends vals packed little-endian, w bits each (w <= 32).
pub fn pack(b: &mut Vec<u8>, vals: &[u32], w: u8) {
    if w == 0 {
        return;
    }
    b.reserve(packed_len(vals.len(), w as usize));
    let mut acc: u64 = 0;
    let mut nb: u32 = 0;
    for &v in vals {
        acc |= (v as u64) << nb;
        nb += w as u32;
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

/// Little-endian u64 at off, zero-padded past the end.
#[inline]
fn load64(p: &[u8], off: usize) -> u64 {
    if let Some(s) = p.get(off..off + 8) {
        return u64::from_le_bytes(s.try_into().unwrap());
    }
    let mut v = 0u64;
    for (k, &b) in p.get(off..).unwrap_or(&[]).iter().enumerate().take(8) {
        v |= (b as u64) << (8 * k);
    }
    v
}

#[inline(always)]
fn unpack_w<const W: usize>(out: &mut [u32], p: &[u8]) {
    let mask: u64 = (1u64 << W) - 1;
    let mut i = 0;
    let mut byte0 = 0;
    // Whole groups while a 40-byte window fits: one bounds check per group, then constant offsets
    // into a fixed-size array (no checks inside the group).
    while i + 8 <= out.len() && byte0 + 40 <= p.len() {
        let g: &[u8; 40] = p[byte0..byte0 + 40].try_into().unwrap();
        let o: &mut [u32; 8] = (&mut out[i..i + 8]).try_into().unwrap();
        for k in 0..8 {
            let bit = k * W;
            let v = u64::from_le_bytes(g[bit / 8..bit / 8 + 8].try_into().unwrap()) >> (bit % 8);
            o[k] = (v & mask) as u32;
        }
        i += 8;
        byte0 += W;
    }
    for (j, o) in out[i..].iter_mut().enumerate() {
        let bit = (i + j) * W;
        *o = ((load64(p, bit >> 3) >> (bit & 7)) & mask) as u32;
    }
}

macro_rules! by_width {
    ($w:expr, $f:ident, $args:tt, [$($n:literal)*]) => {
        match $w { $($n => $f::<$n> $args,)* _ => unreachable!() }
    };
}

/// Unpacks out.len() values of width w.
pub fn unpack(out: &mut [u32], p: &[u8], w: u8) -> Result<()> {
    if w > 32 || p.len() != packed_len(out.len(), w as usize) {
        return Err(Error::BadEncoding);
    }
    if w == 0 {
        out.fill(0);
        return Ok(());
    }
    by_width!(w, unpack_w, (out, p),
        [1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    extern crate std;

    #[test]
    fn pack_roundtrip_all_widths() {
        let mut seed = 42u64;
        let mut rnd = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for w in 0..=32u8 {
            for n in [0usize, 1, 7, 8, 9, 15, 16, 17, 39, 40, 41, 63, 64, 65, 1000] {
                let m = if w == 0 { 0 } else { (1u64 << w) - 1 };
                let vals: Vec<u32> = (0..n).map(|_| (rnd() & m) as u32).collect();
                let mut b = Vec::new();
                pack(&mut b, &vals, w);
                assert_eq!(b.len(), packed_len(n, w as usize));
                let mut out = std::vec![0xdeadu32; n];
                unpack(&mut out, &b, w).unwrap();
                assert_eq!(vals, out, "w={w} n={n}");
            }
        }
    }

    #[test]
    fn varints() {
        let mut b = Vec::new();
        for v in [0i64, 1, -1, 63, -64, 300, i64::MAX, i64::MIN] {
            b.clear();
            put_varint(&mut b, v);
            let mut p = 0;
            assert_eq!(varint(&b, &mut p).unwrap(), v);
            assert_eq!(p, b.len());
        }
        let mut p = 0;
        assert!(uvarint(&[0x80], &mut p).is_err());
        let mut p = 0;
        assert!(uvarint(&[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02], &mut p).is_err());
        assert_eq!(width_for(0), 0);
        assert_eq!(width_for(2), 1);
        assert_eq!(width_for(3), 2);
        assert_eq!(width_for(256), 8);
        assert_eq!(width_for(257), 9);
    }
}
