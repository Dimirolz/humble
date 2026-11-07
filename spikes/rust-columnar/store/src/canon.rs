//! Canonical form of a part file, for cross-language comparison.
//!
//! The v3 format always zstd-compresses dictionaries and edges (and, with the zstd codecs, other
//! sections). Go uses klauspost/compress, Rust the C libzstd: both decode each other's frames but
//! produce different compressed bytes, so a part written by Rust is never SHA-identical to Go's.
//! The canonical form replaces every section by its raw bytes (flags 0, clen = rawLen, CRC of the
//! raw bytes, offsets recomputed) and keeps everything else of the header verbatim. Two parts with
//! equal canonical digests hold identical decoded content and identical metadata. The harness
//! computes the same form in Go independently (harness/canon.go).

use crate::error::{Error, Result};
use crate::part::{crc, zstd_decompress_into, PART_MAGIC, PREFIX_SIZE, SEC_ZSTD};
use crate::varint::{put_uvarint, uvarint, varint};
use sha2::{Digest, Sha256};

pub fn canonical(b: &[u8]) -> Result<Vec<u8>> {
    let bad = |w: &str| Error::part(format!("canonical: {w}"));
    if b.len() < PREFIX_SIZE || &b[..8] != PART_MAGIC {
        return Err(bad("bad magic"));
    }
    let hl = u32::from_le_bytes(b[12..16].try_into().unwrap()) as usize;
    let head = b.get(PREFIX_SIZE..PREFIX_SIZE + hl).ok_or_else(|| bad("short header"))?;
    let data = &b[PREFIX_SIZE + hl..];
    let mut i = 0usize;
    let uv = |i: &mut usize| -> Result<u64> {
        let (v, k) = uvarint(&head[*i..]);
        if k <= 0 {
            return Err(bad("varint"));
        }
        *i += k as usize;
        Ok(v)
    };
    let sv = |i: &mut usize| -> Result<i64> {
        let (v, k) = varint(&head[*i..]);
        if k <= 0 {
            return Err(bad("varint"));
        }
        *i += k as usize;
        Ok(v)
    };
    let sl = uv(&mut i)? as usize;
    i += sl;
    sv(&mut i)?; // day
    uv(&mut i)?; // rows
    sv(&mut i)?; // min
    sv(&mut i)?; // max
    uv(&mut i)?; // users
    uv(&mut i)?; // stable
    let nb = uv(&mut i)?;
    for _ in 0..nb {
        uv(&mut i)?;
        uv(&mut i)?;
    }
    let fixed = &head[..i];
    let nsec = uv(&mut i)?;
    let mut nh = fixed.to_vec();
    put_uvarint(&mut nh, nsec);
    let mut body = Vec::with_capacity(data.len() * 2);
    let mut dec = Vec::new();
    for _ in 0..nsec {
        let off = uv(&mut i)? as usize;
        let clen = uv(&mut i)? as usize;
        let raw_len = uv(&mut i)? as usize;
        let _c = u32::from_le_bytes(head.get(i..i + 4).ok_or_else(|| bad("section"))?.try_into().unwrap());
        let flags = *head.get(i + 4).ok_or_else(|| bad("section"))?;
        i += 5;
        let src = data.get(off..off + clen).ok_or_else(|| bad("section bounds"))?;
        let raw: &[u8] = if flags & SEC_ZSTD != 0 {
            zstd_decompress_into(src, &mut dec, raw_len).map_err(|e| bad(&e))?;
            &dec
        } else {
            src
        };
        if raw.len() != raw_len {
            return Err(bad("raw length"));
        }
        put_uvarint(&mut nh, body.len() as u64);
        put_uvarint(&mut nh, raw.len() as u64);
        put_uvarint(&mut nh, raw.len() as u64);
        nh.extend_from_slice(&crc(raw).to_le_bytes());
        nh.push(0);
        body.extend_from_slice(raw);
    }
    if i != head.len() {
        return Err(bad("trailing header bytes"));
    }
    let mut out = Vec::with_capacity(PREFIX_SIZE + nh.len() + body.len());
    out.extend_from_slice(&b[..12]);
    out.extend_from_slice(&(nh.len() as u32).to_le_bytes());
    out.extend_from_slice(&crc(&nh).to_le_bytes());
    out.extend_from_slice(&nh);
    out.extend_from_slice(&body);
    Ok(out)
}

pub fn canonical_digest(b: &[u8]) -> Result<String> {
    Ok(crate::store::hex(&Sha256::digest(&canonical(b)?)))
}
