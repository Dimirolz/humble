//! Go's encoding/binary varints, with the same acceptance rules (binary.Uvarint returns n <= 0 on
//! error: 0 for a short buffer, negative on overflow).

#[inline]
pub fn put_uvarint(b: &mut Vec<u8>, mut x: u64) {
    while x >= 0x80 {
        b.push(x as u8 | 0x80);
        x >>= 7;
    }
    b.push(x as u8);
}

#[inline]
pub fn put_varint(b: &mut Vec<u8>, x: i64) {
    let mut ux = (x as u64) << 1;
    if x < 0 {
        ux = !ux;
    }
    put_uvarint(b, ux)
}

/// Returns (value, bytes read); bytes read is 0 or negative on error, like Go.
#[inline]
pub fn uvarint(buf: &[u8]) -> (u64, isize) {
    let mut x: u64 = 0;
    let mut s: u32 = 0;
    for (i, &b) in buf.iter().enumerate() {
        if i == 10 {
            return (0, -(i as isize + 1)); // overflow
        }
        if b < 0x80 {
            if i == 9 && b > 1 {
                return (0, -(i as isize + 1)); // overflow
            }
            return (x | (b as u64) << s, i as isize + 1);
        }
        x |= ((b & 0x7f) as u64) << s;
        s += 7;
    }
    (0, 0)
}

#[inline]
pub fn varint(buf: &[u8]) -> (i64, isize) {
    let (ux, n) = uvarint(buf);
    let mut x = (ux >> 1) as i64;
    if ux & 1 != 0 {
        x = !x;
    }
    (x, n)
}

/// A cursor over a byte slice for the common "read or fail" pattern.
pub struct Reader<'a> {
    pub b: &'a [u8],
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Reader { b }
    }
    #[inline]
    pub fn uv(&mut self) -> Option<u64> {
        let (v, k) = uvarint(self.b);
        if k <= 0 {
            return None;
        }
        self.b = &self.b[k as usize..];
        Some(v)
    }
    #[inline]
    pub fn sv(&mut self) -> Option<i64> {
        let (v, k) = varint(self.b);
        if k <= 0 {
            return None;
        }
        self.b = &self.b[k as usize..];
        Some(v)
    }
    /// Go's readStr: uvarint length then bytes.
    #[inline]
    pub fn str(&mut self) -> Option<&'a [u8]> {
        let (n, k) = uvarint(self.b);
        if k <= 0 || n > (self.b.len() - k as usize) as u64 {
            return None;
        }
        let k = k as usize;
        let s = &self.b[k..k + n as usize];
        self.b = &self.b[k + n as usize..];
        Some(s)
    }
}

#[inline]
pub fn put_str(b: &mut Vec<u8>, s: &[u8]) {
    put_uvarint(b, s.len() as u64);
    b.extend_from_slice(s);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        for x in [0u64, 1, 127, 128, 300, u32::MAX as u64, u64::MAX] {
            let mut b = vec![];
            put_uvarint(&mut b, x);
            assert_eq!(uvarint(&b), (x, b.len() as isize));
        }
        for x in [0i64, -1, 1, i64::MIN, i64::MAX, -300] {
            let mut b = vec![];
            put_varint(&mut b, x);
            assert_eq!(varint(&b), (x, b.len() as isize));
        }
        assert_eq!(uvarint(&[0x80]), (0, 0));
        assert_eq!(uvarint(&[0xff; 11]).1, -11);
        assert_eq!(uvarint(&[0xff; 10]).1, 0);
    }
}
