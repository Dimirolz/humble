//! A small JSON reader and the one writer the core needs, matching the Zig core's std.json use:
//! strict RFC 8259 (strict UTF-8, no unpaired surrogate escapes), struct fields by name with unknown
//! fields ignored, a duplicate known field is `DuplicateField`, ints may come as JSON strings, and a
//! dynamic value (custom event props) is re-serialized the way Zig's `std.json.Stringify` does.
//!
//! The reader is iterative and builds a flat token tape (no recursion, no recursive drops), so a
//! hostile 16 KB tracker body of nested brackets cannot overflow the Wasm stack.
use crate::{Error, Result};
use alloc::vec::Vec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tok {
    Null,
    True,
    False,
    /// raw number text: src[start..end]
    Num(u32, u32),
    /// string bytes: src[start..end] (no escapes) or, if `esc`, sbuf[start..end]
    Str { start: u32, end: u32, esc: bool },
    /// index of the matching end token
    ArrBegin(u32),
    ArrEnd,
    ObjBegin(u32),
    ObjEnd,
}

pub struct Doc<'a> {
    pub src: &'a [u8],
    pub toks: Vec<Tok>,
    sbuf: Vec<u8>,
}

fn is_ws(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

fn hex4(b: &[u8]) -> Option<u32> {
    let mut v = 0u32;
    for &c in b {
        let d = match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            b'A'..=b'F' => c - b'A' + 10,
            _ => return None,
        };
        v = v * 16 + d as u32;
    }
    Some(v)
}

struct P<'a> {
    s: &'a [u8],
    i: usize,
    toks: Vec<Tok>,
    sbuf: Vec<u8>,
}

impl P<'_> {
    fn ws(&mut self) {
        while self.i < self.s.len() && is_ws(self.s[self.i]) {
            self.i += 1;
        }
    }
    fn peek(&self) -> Result<u8> {
        self.s.get(self.i).copied().ok_or(Error::UnexpectedEndOfInput)
    }
    fn lit(&mut self, w: &[u8], t: Tok) -> Result<()> {
        for &c in w {
            if self.peek()? != c {
                return Err(Error::SyntaxError);
            }
            self.i += 1;
        }
        self.toks.push(t);
        Ok(())
    }
    fn digits(&mut self) -> Result<usize> {
        let st = self.i;
        while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
            self.i += 1;
        }
        if self.i == st {
            self.peek()?;
            return Err(Error::SyntaxError);
        }
        Ok(self.i - st)
    }
    fn number(&mut self) -> Result<()> {
        let st = self.i;
        if self.s[self.i] == b'-' {
            self.i += 1;
        }
        if self.peek()? == b'0' {
            self.i += 1;
        } else {
            self.digits()?;
        }
        if self.i < self.s.len() && self.s[self.i] == b'.' {
            self.i += 1;
            self.digits()?;
        }
        if self.i < self.s.len() && (self.s[self.i] | 0x20) == b'e' {
            self.i += 1;
            if matches!(self.peek()?, b'+' | b'-') {
                self.i += 1;
            }
            self.digits()?;
        }
        self.toks.push(Tok::Num(st as u32, self.i as u32));
        Ok(())
    }
    /// at the opening quote
    fn string(&mut self) -> Result<()> {
        self.i += 1;
        let st = self.i;
        // fast path: no escapes
        loop {
            let c = self.peek()?;
            if c == b'"' {
                core::str::from_utf8(&self.s[st..self.i]).map_err(|_| Error::SyntaxError)?;
                self.toks.push(Tok::Str { start: st as u32, end: self.i as u32, esc: false });
                self.i += 1;
                return Ok(());
            }
            if c == b'\\' {
                break;
            }
            if c < 0x20 {
                return Err(Error::SyntaxError);
            }
            self.i += 1;
        }
        let bst = self.sbuf.len();
        let mut seg = st;
        loop {
            let c = self.peek()?;
            if c == b'"' || c == b'\\' {
                let raw = &self.s[seg..self.i];
                core::str::from_utf8(raw).map_err(|_| Error::SyntaxError)?;
                self.sbuf.extend_from_slice(raw);
                if c == b'"' {
                    self.toks.push(Tok::Str { start: bst as u32, end: self.sbuf.len() as u32, esc: true });
                    self.i += 1;
                    return Ok(());
                }
                self.i += 1;
                let e = self.peek()?;
                self.i += 1;
                let ch = match e {
                    b'"' => b'"',
                    b'\\' => b'\\',
                    b'/' => b'/',
                    b'b' => 8,
                    b'f' => 12,
                    b'n' => b'\n',
                    b'r' => b'\r',
                    b't' => b'\t',
                    b'u' => {
                        let mut cp = self.u4()?;
                        if (0xDC00..0xE000).contains(&cp) {
                            return Err(Error::SyntaxError);
                        }
                        if (0xD800..0xDC00).contains(&cp) {
                            if self.peek()? != b'\\' {
                                return Err(Error::SyntaxError);
                            }
                            self.i += 1;
                            if self.peek()? != b'u' {
                                return Err(Error::SyntaxError);
                            }
                            self.i += 1;
                            let lo = self.u4()?;
                            if !(0xDC00..0xE000).contains(&lo) {
                                return Err(Error::SyntaxError);
                            }
                            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                        }
                        let ch = char::from_u32(cp).ok_or(Error::SyntaxError)?;
                        let mut tmp = [0u8; 4];
                        self.sbuf.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
                        seg = self.i;
                        continue;
                    }
                    _ => return Err(Error::SyntaxError),
                };
                self.sbuf.push(ch);
                seg = self.i;
                continue;
            }
            if c < 0x20 {
                return Err(Error::SyntaxError);
            }
            self.i += 1;
        }
    }
    fn u4(&mut self) -> Result<u32> {
        if self.s.len() - self.i < 4 {
            return Err(Error::UnexpectedEndOfInput);
        }
        let v = hex4(&self.s[self.i..self.i + 4]).ok_or(Error::SyntaxError)?;
        self.i += 4;
        Ok(v)
    }
    fn key(&mut self) -> Result<()> {
        self.ws();
        if self.peek()? != b'"' {
            return Err(Error::SyntaxError);
        }
        self.string()?;
        self.ws();
        if self.peek()? != b':' {
            return Err(Error::SyntaxError);
        }
        self.i += 1;
        Ok(())
    }
}

pub fn parse(src: &[u8]) -> Result<Doc<'_>> {
    let mut p = P { s: src, i: 0, toks: Vec::new(), sbuf: Vec::new() };
    // open containers: (is_object, index of the begin token)
    let mut stack: Vec<(bool, usize)> = Vec::new();
    'value: loop {
        p.ws();
        let c = p.peek()?;
        match c {
            b'{' => {
                p.i += 1;
                stack.push((true, p.toks.len()));
                p.toks.push(Tok::ObjBegin(0));
                p.ws();
                if p.peek()? != b'}' {
                    p.key()?;
                    continue 'value;
                }
                // empty object: closed below
            }
            b'[' => {
                p.i += 1;
                stack.push((false, p.toks.len()));
                p.toks.push(Tok::ArrBegin(0));
                p.ws();
                if p.peek()? != b']' {
                    continue 'value;
                }
            }
            b'"' => p.string()?,
            b't' => p.lit(b"true", Tok::True)?,
            b'f' => p.lit(b"false", Tok::False)?,
            b'n' => p.lit(b"null", Tok::Null)?,
            b'-' | b'0'..=b'9' => p.number()?,
            _ => return Err(Error::SyntaxError),
        }
        // a value (or an empty container's opening) is done: commas and closings
        loop {
            let Some(&(obj, bi)) = stack.last() else {
                p.ws();
                if p.i != src.len() {
                    return Err(Error::SyntaxError);
                }
                return Ok(Doc { src, toks: p.toks, sbuf: p.sbuf });
            };
            p.ws();
            let c = p.peek()?;
            if c == b',' {
                p.i += 1;
                if obj {
                    p.key()?;
                }
                continue 'value;
            }
            if c != if obj { b'}' } else { b']' } {
                return Err(Error::SyntaxError);
            }
            p.i += 1;
            let end = p.toks.len() as u32;
            p.toks[bi] = if obj { Tok::ObjBegin(end) } else { Tok::ArrBegin(end) };
            p.toks.push(if obj { Tok::ObjEnd } else { Tok::ArrEnd });
            stack.pop();
        }
    }
}

impl<'a> Doc<'a> {
    /// Index after the value starting at token i.
    pub fn skip(&self, i: usize) -> usize {
        match self.toks[i] {
            Tok::ArrBegin(e) | Tok::ObjBegin(e) => e as usize + 1,
            _ => i + 1,
        }
    }

    pub fn str_at(&self, i: usize) -> Option<&[u8]> {
        match self.toks[i] {
            Tok::Str { start, end, esc } => Some(if esc { &self.sbuf[start as usize..end as usize] } else { &self.src[start as usize..end as usize] }),
            _ => None,
        }
    }

    /// The value indices of the named fields of the object at token i. Unknown fields are skipped,
    /// a repeated known field is DuplicateField, a non-object is UnexpectedToken.
    pub fn fields<const N: usize>(&self, i: usize, names: [&str; N]) -> Result<[Option<usize>; N]> {
        let Tok::ObjBegin(end) = self.toks[i] else { return Err(Error::UnexpectedToken) };
        let mut out = [None; N];
        let mut k = i + 1;
        while k < end as usize {
            let key = self.str_at(k).unwrap_or(b"");
            let v = k + 1;
            if let Some(f) = names.iter().position(|n| n.as_bytes() == key) {
                if out[f].is_some() {
                    return Err(Error::DuplicateField);
                }
                out[f] = Some(v);
            }
            k = self.skip(v);
        }
        Ok(out)
    }

    /// Array element indices of the array at token i (UnexpectedToken if not an array).
    pub fn elems(&self, i: usize) -> Result<Vec<usize>> {
        let Tok::ArrBegin(end) = self.toks[i] else { return Err(Error::UnexpectedToken) };
        let mut out = Vec::new();
        let mut k = i + 1;
        while k < end as usize {
            out.push(k);
            k = self.skip(k);
        }
        Ok(out)
    }

    pub fn is_null(&self, i: usize) -> bool {
        self.toks[i] == Tok::Null
    }

    pub fn string(&self, i: usize) -> Result<&[u8]> {
        self.str_at(i).ok_or(Error::UnexpectedToken)
    }

    /// A required string field.
    pub fn req_str(&self, f: Option<usize>) -> Result<&[u8]> {
        self.string(f.ok_or(Error::MissingField)?)
    }

    /// A string field with a default.
    pub fn str_or(&self, f: Option<usize>, def: &'static [u8]) -> Result<&[u8]> {
        match f {
            None => Ok(def),
            Some(i) => self.string(i),
        }
    }

    /// An optional (`?[]const u8`) string field: absent or null is None.
    pub fn opt_str(&self, f: Option<usize>) -> Result<Option<&[u8]>> {
        match f {
            Some(i) if !self.is_null(i) => Ok(Some(self.string(i)?)),
            _ => Ok(None),
        }
    }

    pub fn int(&self, i: usize, min: i64, max: i64) -> Result<i64> {
        let s = match self.toks[i] {
            Tok::Num(a, b) => &self.src[a as usize..b as usize],
            Tok::Str { .. } => self.str_at(i).unwrap(),
            _ => return Err(Error::UnexpectedToken),
        };
        slice_to_int(s, min, max)
    }

    pub fn i64_or(&self, f: Option<usize>, def: i64) -> Result<i64> {
        match f {
            None => Ok(def),
            Some(i) => self.int(i, i64::MIN, i64::MAX),
        }
    }

    pub fn req_i64(&self, f: Option<usize>) -> Result<i64> {
        self.int(f.ok_or(Error::MissingField)?, i64::MIN, i64::MAX)
    }

    pub fn bool_or(&self, f: Option<usize>, def: bool) -> Result<bool> {
        match f.map(|i| self.toks[i]) {
            None => Ok(def),
            Some(Tok::True) => Ok(true),
            Some(Tok::False) => Ok(false),
            Some(_) => Err(Error::UnexpectedToken),
        }
    }

    /// Checks that no object inside the value at i repeats a key (std.json.Value parsing).
    pub fn check_dup_keys(&self, i: usize) -> Result<()> {
        let end = self.skip(i);
        let mut keys: Vec<&[u8]> = Vec::new();
        for k in i..end {
            if let Tok::ObjBegin(e) = self.toks[k] {
                keys.clear();
                let mut j = k + 1;
                while j < e as usize {
                    keys.push(self.str_at(j).unwrap_or(b""));
                    j = self.skip(j + 1);
                }
                keys.sort_unstable();
                if keys.windows(2).any(|w| w[0] == w[1]) {
                    return Err(Error::DuplicateField);
                }
            }
        }
        Ok(())
    }

    /// Writes the value at i as Zig's std.json.Stringify writes a parsed std.json.Value (minified;
    /// integers that fit i64 and overflowing numbers verbatim, other numbers as the shortest f64).
    pub fn stringify(&self, i: usize, out: &mut Vec<u8>) {
        let end = self.skip(i);
        // per open container: (is_object, items written so far)
        let mut stack: Vec<(bool, usize)> = Vec::new();
        for k in i..end {
            let t = self.toks[k];
            if matches!(t, Tok::ArrEnd | Tok::ObjEnd) {
                stack.pop();
                out.push(if t == Tok::ObjEnd { b'}' } else { b']' });
                continue;
            }
            if let Some(top) = stack.last_mut() {
                // objects alternate key, value: a key gets a comma before it, a value a colon
                if top.0 {
                    if top.1 % 2 == 1 {
                        out.push(b':');
                    } else if top.1 > 0 {
                        out.push(b',');
                    }
                } else if top.1 > 0 {
                    out.push(b',');
                }
                top.1 += 1;
            }
            match t {
                Tok::Null => out.extend_from_slice(b"null"),
                Tok::True => out.extend_from_slice(b"true"),
                Tok::False => out.extend_from_slice(b"false"),
                Tok::Num(a, b) => write_number(out, &self.src[a as usize..b as usize]),
                Tok::Str { .. } => write_zig_str(out, self.str_at(k).unwrap()),
                Tok::ArrBegin(_) => {
                    out.push(b'[');
                    stack.push((false, 0));
                }
                Tok::ObjBegin(_) => {
                    out.push(b'{');
                    stack.push((true, 0));
                }
                Tok::ArrEnd | Tok::ObjEnd => {}
            }
        }
    }
}

fn int_formatted(s: &[u8]) -> bool {
    s != b"-0" && !s.iter().any(|&c| c == b'.' || c == b'e' || c == b'E')
}

fn parse_i64(s: &[u8]) -> Result<i64> {
    let (neg, d) = match s.first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    if d.is_empty() {
        return Err(Error::InvalidCharacter);
    }
    let mut v: i64 = 0;
    for &c in d {
        if !c.is_ascii_digit() {
            return Err(Error::InvalidCharacter);
        }
        let x = (c - b'0') as i64;
        v = v.checked_mul(10).and_then(|v| if neg { v.checked_sub(x) } else { v.checked_add(x) }).ok_or(Error::Overflow)?;
    }
    Ok(v)
}

/// std.json's sliceToInt for an integer type with the given range.
fn slice_to_int(s: &[u8], min: i64, max: i64) -> Result<i64> {
    if int_formatted(s) {
        let v = parse_i64(s)?;
        if v < min || v > max {
            return Err(Error::Overflow);
        }
        return Ok(v);
    }
    let f: f64 = core::str::from_utf8(s).ok().and_then(|t| t.parse().ok()).ok_or(Error::InvalidCharacter)?;
    if f.is_nan() {
        return Err(Error::InvalidNumber);
    }
    if f.is_finite() && f.abs() < 9.007199254740992e15 && (f as i64) as f64 != f {
        return Err(Error::InvalidNumber);
    }
    if f > max as f64 || f < min as f64 {
        return Err(Error::Overflow);
    }
    Ok(f as i64)
}

fn write_number(out: &mut Vec<u8>, s: &[u8]) {
    if int_formatted(s) {
        // fits i64: printed back as the same digits; overflows: kept as a number string
        out.extend_from_slice(s);
        return;
    }
    let f: f64 = core::str::from_utf8(s).ok().and_then(|t| t.parse().ok()).unwrap_or(f64::INFINITY);
    if !f.is_finite() {
        out.extend_from_slice(s);
        return;
    }
    use core::fmt::Write;
    struct W<'a>(&'a mut Vec<u8>);
    impl Write for W<'_> {
        fn write_str(&mut self, s: &str) -> core::fmt::Result {
            self.0.extend_from_slice(s.as_bytes());
            Ok(())
        }
    }
    let _ = write!(W(out), "{}", f);
}

/// Zig std.json string escaping (escape_unicode = false).
fn write_zig_str(out: &mut Vec<u8>, s: &[u8]) {
    out.push(b'"');
    for &c in s {
        match c {
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'"' => out.extend_from_slice(b"\\\""),
            8 => out.extend_from_slice(b"\\b"),
            12 => out.extend_from_slice(b"\\f"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0..=0x1f => {
                out.extend_from_slice(b"\\u00");
                out.push(HEX[(c >> 4) as usize]);
                out.push(HEX[(c & 15) as usize]);
            }
            _ => out.push(c),
        }
    }
    out.push(b'"');
}

pub const HEX: &[u8; 16] = b"0123456789abcdef";

/// The core's own JSON string writer (query.zig writeJsonStr): bytes as they are, escapes for
/// quote, backslash, \n \r \t and other control characters as \u00xx.
pub fn write_str(out: &mut Vec<u8>, s: &[u8]) {
    out.push(b'"');
    for &c in s {
        match c {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0..=0x1f => {
                out.extend_from_slice(b"\\u00");
                out.push(HEX[(c >> 4) as usize]);
                out.push(HEX[(c & 15) as usize]);
            }
            _ => out.push(c),
        }
    }
    out.push(b'"');
}

/// Decimal integer (no core::fmt in the hot output path).
pub fn write_int(out: &mut Vec<u8>, v: i64) {
    if v < 0 {
        out.push(b'-');
    }
    write_uint(out, v.unsigned_abs());
}

pub fn write_uint(out: &mut Vec<u8>, mut v: u64) {
    let mut tmp = [0u8; 20];
    let mut n = 0;
    loop {
        tmp[19 - n] = b'0' + (v % 10) as u8;
        n += 1;
        v /= 10;
        if v == 0 {
            break;
        }
    }
    out.extend_from_slice(&tmp[20 - n..]);
}

#[cfg(test)]
mod tests {
    use super::*;
    extern crate std;
    use std::vec::Vec;

    fn rt(s: &str) -> std::string::String {
        let d = parse(s.as_bytes()).unwrap();
        let mut o = Vec::new();
        d.stringify(0, &mut o);
        std::string::String::from_utf8(o).unwrap()
    }

    #[test]
    fn stringify_like_zig() {
        // expected strings are Zig 0.17.1's std.json output for the same inputs
        assert_eq!(rt(r#"{"a":1.5,"c":0.1,"d":-0.0,"e":100000000000000000000,"f":1e400,"g":2.0,"h":123456789012.25,"j":1e-7}"#),
            r#"{"a":1.5,"c":0.1,"d":-0,"e":100000000000000000000,"f":1e400,"g":2,"h":123456789012.25,"j":0.0000001}"#);
        assert_eq!(rt("[1,[true,null],{}]"), "[1,[true,null],{}]");
        assert_eq!(rt("{\"a\":1.0e0, \"b\" : [ ] }"), r#"{"a":1,"b":[]}"#);
        assert_eq!(rt(r#"{"x":"a\u0001\"\\/\u00e9\ud83d\ude00"}"#), "{\"x\":\"a\\u0001\\\"\\\\/\u{e9}\u{1f600}\"}");
    }

    #[test]
    fn errors() {
        let bad: [&[u8]; 13] = [b"", b"{", b"[1,]", b"{\"a\":1,}", b"01", b"1.", b"-", b"\"\\ud800x\"", b"\"\\udc00\"", b"\"\x01\"", b"tru", b"{} x", b"\"\xff\""];
        for s in bad {
            assert!(parse(s).is_err(), "{s:?}");
        }
        let d = parse(br#"{"x":1,"x":2}"#).unwrap();
        assert_eq!(d.check_dup_keys(0), Err(Error::DuplicateField));
        assert_eq!(d.fields(0, ["x"]).err(), Some(Error::DuplicateField));
        assert_eq!(slice_to_int(b"12", i64::MIN, i64::MAX), Ok(12));
        assert_eq!(slice_to_int(b"1e3", i64::MIN, i64::MAX), Ok(1000));
        assert_eq!(slice_to_int(b"1.5", i64::MIN, i64::MAX), Err(Error::InvalidNumber));
        assert_eq!(slice_to_int(b"99999999999999999999", i64::MIN, i64::MAX), Err(Error::Overflow));
    }

    #[test]
    fn deep_nesting_is_iterative() {
        let mut s = std::string::String::new();
        for _ in 0..100_000 {
            s.push('[');
        }
        for _ in 0..100_000 {
            s.push(']');
        }
        let d = parse(s.as_bytes()).unwrap();
        assert_eq!(d.skip(0), d.toks.len());
    }
}
