//! Per-chunk compression. Every column chunk and rollup section of an HBD2 segment is compressed on its
//! own, so a reader can fetch any subset with HTTP Range requests and still decode it. A stored chunk is
//!   codec u8 | uvarint raw_len | payload
//! codec 0 = raw, 1 = LZ4 block (lz4_flex, pure Rust, no_std). Codec 2 = DEFLATE (miniz_oxide) exists
//! only in builds with the `deflate` feature, for the codec measurement; the shipped core reads 0 and 1.
//! The writer falls back to raw when compression does not make the chunk smaller.
use crate::enc;
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;

pub const RAW: u8 = 0;
pub const LZ4: u8 = 1;
pub const DEFLATE: u8 = 2;
/// The largest raw chunk the reader accepts (a hostile length cannot make it allocate more).
pub const MAX_RAW: usize = 256 << 20;

pub fn supported(codec: u8) -> bool {
    codec == RAW || codec == LZ4 || (codec == DEFLATE && cfg!(feature = "deflate"))
}

/// Appends raw as one stored chunk.
pub fn put(out: &mut Vec<u8>, raw: &[u8], codec: u8) {
    let z: Option<Vec<u8>> = match codec {
        LZ4 if raw.len() > 16 => Some(lz4_flex::block::compress(raw)),
        #[cfg(feature = "deflate")]
        DEFLATE if raw.len() > 16 => Some(miniz_oxide::deflate::compress_to_vec(raw, 1)),
        _ => None,
    };
    match z {
        Some(z) if z.len() + 2 < raw.len() => {
            out.push(codec);
            enc::put_uvarint(out, raw.len() as u64);
            out.extend_from_slice(&z);
        }
        _ => {
            out.push(RAW);
            enc::put_uvarint(out, raw.len() as u64);
            out.extend_from_slice(raw);
        }
    }
}

/// The raw bytes of a stored chunk: borrowed for raw chunks, decompressed otherwise.
pub fn get(chunk: &[u8]) -> Result<Cow<'_, [u8]>> {
    let (&codec, rest) = chunk.split_first().ok_or(Error::BadEncoding)?;
    let mut p = 0;
    let n = enc::uvarint(rest, &mut p)?;
    let body = &rest[p..];
    if n > MAX_RAW as u64 {
        return Err(Error::BadEncoding);
    }
    let n = n as usize;
    match codec {
        RAW => {
            if body.len() != n {
                return Err(Error::BadEncoding);
            }
            Ok(Cow::Borrowed(body))
        }
        LZ4 => {
            // an LZ4 block expands at most ~255x; refuse lengths the payload cannot produce
            if n > body.len().saturating_mul(255) + 16 {
                return Err(Error::BadEncoding);
            }
            let mut out = alloc::vec![0u8; n];
            let got = lz4_flex::block::decompress_into(body, &mut out).map_err(|_| Error::BadEncoding)?;
            if got != n {
                return Err(Error::BadEncoding);
            }
            Ok(Cow::Owned(out))
        }
        #[cfg(feature = "deflate")]
        DEFLATE => {
            let out = miniz_oxide::inflate::decompress_to_vec_with_limit(body, n).map_err(|_| Error::BadEncoding)?;
            if out.len() != n {
                return Err(Error::BadEncoding);
            }
            Ok(Cow::Owned(out))
        }
        _ => Err(Error::BadEncoding),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_and_hostile() {
        let mut data = Vec::new();
        for i in 0..5000u32 {
            data.extend_from_slice(&(i % 37).to_le_bytes());
        }
        for codec in [RAW, LZ4] {
            for raw in [&data[..], &data[..10], &[][..]] {
                let mut c = Vec::new();
                put(&mut c, raw, codec);
                assert_eq!(&get(&c).unwrap()[..], raw);
            }
        }
        let mut c = Vec::new();
        put(&mut c, &data, LZ4);
        assert_eq!(c[0], LZ4);
        assert!(c.len() < data.len() / 4);
        // truncated, wrong length, unknown codec, huge length
        assert!(get(&c[..c.len() - 1]).is_err());
        let mut bad = c.clone();
        bad[1] ^= 1;
        assert!(get(&bad).is_err());
        assert!(get(&[9, 0]).is_err());
        assert!(get(&[1, 0xff, 0xff, 0xff, 0xff, 0x0f, 0]).is_err());
        assert!(get(&[]).is_err());
        let mut x = 0x1234_5678u32;
        for _ in 0..2000 {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            let mut f = c.clone();
            let i = x as usize % f.len();
            f[i] = (x >> 8) as u8;
            let _ = get(&f); // never panics
        }
    }
}
