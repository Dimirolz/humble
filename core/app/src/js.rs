//! JSON values with JavaScript's rules (every number a double, printed the way JSON.stringify does), because the
//! API's answers are defined by the TypeScript product. Parsing is the core's iterative reader.
use hbcore::json::{self, Tok};
use std::cmp::Ordering;
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
pub enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<J>),
    Obj(Vec<(String, J)>),
}

/// nesting a request may use; deeper bodies are refused (building and dropping a value recurses)
const MAX_DEPTH: usize = 100;

impl J {
    pub fn parse(src: &[u8]) -> Result<J, String> {
        let d = json::parse(src).map_err(|e| format!("bad JSON: {}", e.name()))?;
        let mut depth = 0;
        for t in &d.toks {
            match t {
                Tok::ArrBegin(_) | Tok::ObjBegin(_) => depth += 1,
                Tok::ArrEnd | Tok::ObjEnd => depth -= 1,
                _ => {}
            }
            if depth > MAX_DEPTH {
                return Err("bad JSON: nested too deep".into());
            }
        }
        Ok(build(&d, 0))
    }
    pub fn get(&self, k: &str) -> Option<&J> {
        match self {
            J::Obj(o) => o.iter().find(|x| x.0 == k).map(|x| &x.1),
            _ => None,
        }
    }
    /// a field that is there and not null
    pub fn has(&self, k: &str) -> Option<&J> {
        self.get(k).filter(|v| **v != J::Null)
    }
    pub fn str(&self) -> Option<&str> {
        match self {
            J::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn num(&self) -> Option<f64> {
        match self {
            J::Num(n) => Some(*n),
            _ => None,
        }
    }
    pub fn arr(&self) -> Option<&[J]> {
        match self {
            J::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub fn is_obj(&self) -> bool {
        matches!(self, J::Obj(_))
    }
    pub fn s(&self, k: &str) -> &str {
        self.get(k).and_then(J::str).unwrap_or("")
    }
    pub fn i(&self, k: &str) -> i64 {
        self.get(k).and_then(J::num).unwrap_or(0.0) as i64
    }
    pub fn b(&self, k: &str) -> bool {
        self.get(k) == Some(&J::Bool(true))
    }
    pub fn list(&self, k: &str) -> &[J] {
        self.get(k).and_then(J::arr).unwrap_or(&[])
    }
    /// sets a field (in place when it is there)
    pub fn set(&mut self, k: &str, v: impl Into<J>) {
        if let J::Obj(o) = self {
            let v = v.into();
            match o.iter_mut().find(|x| x.0 == k) {
                Some(x) => x.1 = v,
                None => o.push((k.to_string(), v)),
            }
        }
    }
    pub fn with(mut self, k: &str, v: impl Into<J>) -> J {
        self.set(k, v);
        self
    }
    pub fn with_opt<T: Into<J>>(self, k: &str, v: Option<T>) -> J {
        match v {
            Some(v) => self.with(k, v),
            None => self,
        }
    }
    pub fn write(&self, o: &mut String) {
        match self {
            J::Null => o.push_str("null"),
            J::Bool(b) => o.push_str(if *b { "true" } else { "false" }),
            J::Num(n) => write_num(o, *n),
            J::Str(s) => write_str(o, s),
            J::Arr(a) => {
                o.push('[');
                for (i, x) in a.iter().enumerate() {
                    if i > 0 {
                        o.push(',');
                    }
                    x.write(o);
                }
                o.push(']');
            }
            J::Obj(a) => {
                o.push('{');
                for (i, (k, x)) in a.iter().enumerate() {
                    if i > 0 {
                        o.push(',');
                    }
                    write_str(o, k);
                    o.push(':');
                    x.write(o);
                }
                o.push('}');
            }
        }
    }
}

impl std::fmt::Display for J {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let mut s = String::new();
        self.write(&mut s);
        f.write_str(&s)
    }
}

fn build(d: &json::Doc, i: usize) -> J {
    let text = |i| String::from_utf8_lossy(d.str_at(i).unwrap_or(b"")).into_owned();
    match d.toks[i] {
        Tok::Null => J::Null,
        Tok::True => J::Bool(true),
        Tok::False => J::Bool(false),
        Tok::Num(a, b) => J::Num(std::str::from_utf8(&d.src[a as usize..b as usize]).ok().and_then(|s| s.parse().ok()).unwrap_or(0.0)),
        Tok::Str { .. } => J::Str(text(i)),
        Tok::ArrBegin(e) => {
            let mut out = Vec::new();
            let mut k = i + 1;
            while k < e as usize {
                out.push(build(d, k));
                k = d.skip(k);
            }
            J::Arr(out)
        }
        Tok::ObjBegin(e) => {
            let mut out: Vec<(String, J)> = Vec::new();
            let mut k = i + 1;
            while k < e as usize {
                let (key, v) = (text(k), build(d, k + 1));
                // a repeated key: the last value wins, as in JSON.parse (small objects only: requests)
                match if out.len() <= 64 { out.iter_mut().find(|x| x.0 == key) } else { None } {
                    Some(x) => x.1 = v,
                    None => out.push((key, v)),
                }
                k = d.skip(k + 1);
            }
            J::Obj(out)
        }
        Tok::ArrEnd | Tok::ObjEnd => J::Null,
    }
}

fn write_num(o: &mut String, n: f64) {
    if !n.is_finite() {
        o.push_str("null");
    } else if n == 0.0 {
        o.push('0');
    } else if n.abs() >= 1e21 || n.abs() < 1e-6 {
        let s = format!("{n:e}");
        o.push_str(&if s.contains("e-") { s } else { s.replace('e', "e+") });
    } else {
        let _ = write!(o, "{n}");
    }
}

pub fn write_str(o: &mut String, s: &str) {
    o.push('"');
    let mut from = 0;
    for (i, c) in s.bytes().enumerate() {
        if c >= 0x20 && c != b'"' && c != b'\\' {
            continue;
        }
        o.push_str(&s[from..i]);
        from = i + 1;
        match c {
            b'"' => o.push_str("\\\""),
            b'\\' => o.push_str("\\\\"),
            b'\n' => o.push_str("\\n"),
            b'\r' => o.push_str("\\r"),
            b'\t' => o.push_str("\\t"),
            8 => o.push_str("\\b"),
            12 => o.push_str("\\f"),
            _ => {
                let _ = write!(o, "\\u{c:04x}");
            }
        }
    }
    o.push_str(&s[from..]);
    o.push('"');
}

macro_rules! from {
    ($($t:ty => |$v:ident| $e:expr),* $(,)?) => { $(impl From<$t> for J { fn from($v: $t) -> J { $e } })* };
}
from! {
    bool => |v| J::Bool(v),
    f64 => |v| J::Num(v),
    i64 => |v| J::Num(v as f64),
    u64 => |v| J::Num(v as f64),
    u32 => |v| J::Num(v as f64),
    i32 => |v| J::Num(v as f64),
    usize => |v| J::Num(v as f64),
    String => |v| J::Str(v),
    &str => |v| J::Str(v.to_string()),
    &String => |v| J::Str(v.clone()),
    &J => |v| v.clone(),
}
impl<T: Into<J>> From<Vec<T>> for J {
    fn from(v: Vec<T>) -> J {
        J::Arr(v.into_iter().map(Into::into).collect())
    }
}
impl<T: Into<J>> From<Option<T>> for J {
    fn from(v: Option<T>) -> J {
        v.map_or(J::Null, Into::into)
    }
}

/// a list of names as a JSON array
pub fn strs<S: AsRef<str>>(v: &[S]) -> J {
    J::Arr(v.iter().map(|s| J::Str(s.as_ref().to_string())).collect())
}

/// an object literal: obj!{"a": 1, "b": x}
#[macro_export]
macro_rules! obj {
    ($($k:literal : $v:expr),* $(,)?) => { $crate::js::J::Obj(vec![$(($k.to_string(), $crate::js::J::from($v))),*]) };
}

// ---------------------------------------------------------------------------------------------- strings

pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}
/// at most n UTF-16 units (never half a character)
pub fn cut16(s: &str, n: usize) -> &str {
    let mut k = 0;
    for (i, c) in s.char_indices() {
        k += c.len_utf16();
        if k > n {
            return &s[..i];
        }
    }
    s
}
/// what JavaScript's trim and \s take for a space: Rust's own idea has U+0085 and lacks U+FEFF
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || c != '\u{85}' && c.is_whitespace()
}
/// String.prototype.trim
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}
/// JavaScript's string order
pub fn cmp16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
/// Math.round
pub fn round(x: f64) -> f64 {
    (x + 0.5).floor()
}
pub fn round1(x: f64) -> f64 {
    round(x * 10.0) / 10.0
}
/// encodeURIComponent
pub fn uri(s: &str) -> String {
    let mut o = String::new();
    for c in s.bytes() {
        if c.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&c) {
            o.push(c as char);
        } else {
            let _ = write!(o, "%{c:02X}");
        }
    }
    o
}
/// %XX decoding; None: malformed, or not UTF-8. `form`: + is a space (query strings).
pub fn unuri(s: &str, form: bool) -> Option<String> {
    let (b, mut o, mut i) = (s.as_bytes(), Vec::with_capacity(s.len()), 0);
    while i < b.len() {
        match b[i] {
            b'%' => {
                let h = b.get(i + 1..i + 3).filter(|h| h.iter().all(u8::is_ascii_hexdigit));
                match h {
                    Some(h) => {
                        o.push(u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()?);
                        i += 2;
                    }
                    None if form => o.push(b'%'),
                    None => return None,
                }
            }
            b'+' if form => o.push(b' '),
            c => o.push(c),
        }
        i += 1;
    }
    if form {
        return Some(String::from_utf8_lossy(&o).into_owned());
    }
    String::from_utf8(o).ok()
}
pub fn hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    b.iter().flat_map(|c| [H[(c >> 4) as usize] as char, H[(c & 15) as usize] as char]).collect()
}
pub fn sha256_hex(b: &[u8]) -> String {
    hex(&sha256(b))
}
pub fn sha256(b: &[u8]) -> [u8; 32] {
    let mut h = hbcore::sha256::Sha256::new();
    h.update(b);
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn like_js() {
        let p = |s: &str| J::parse(s.as_bytes()).unwrap().to_string();
        assert_eq!(p("[1.0,-0,1e21,1e-7,0.1,1e20,123456789012345680000,true,null]"), "[1,0,1e+21,1e-7,0.1,100000000000000000000,123456789012345680000,true,null]");
        assert_eq!(p(r#"{"a":1,"b":"\u0001\n\"é","a":2}"#), "{\"a\":2,\"b\":\"\\u0001\\n\\\"é\"}");
        assert!(J::parse("[".repeat(200).as_bytes()).is_err());
        assert!(J::parse(format!("{}{}", "[".repeat(200), "]".repeat(200)).as_bytes()).is_err());
        assert_eq!(uri("a b/ü"), "a%20b%2F%C3%BC");
        assert_eq!(unuri("a%20b+c", true).unwrap(), "a b c");
        assert_eq!(unuri("%zz", false), None);
        assert_eq!(cut16("a😀b", 2), "a");
        assert_eq!(trim("\u{feff} \u{85}a\u{2003}\n"), "\u{85}a");
        assert_eq!((round(-2.5), round(2.5), round1(33.333)), (-2.0, 3.0, 33.3));
    }
}
