//! The bits of Go's encoding/json the format and the engine depend on: PropValue (decode into
//! map[string]RawMessage, More(), Unmarshal of a string, Compact) and the string escaping of
//! json.Marshal (the MANIFEST is compared byte for byte).

const MAX_DEPTH: usize = 10000; // Go's scanner limit

struct P<'a> {
    b: &'a [u8],
    i: usize,
    depth: usize,
}

fn is_ws(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\r' | b'\n')
}

impl<'a> P<'a> {
    fn ws(&mut self) {
        while self.i < self.b.len() && is_ws(self.b[self.i]) {
            self.i += 1;
        }
    }
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }
    fn lit(&mut self, s: &[u8]) -> Option<()> {
        if self.b[self.i..].starts_with(s) {
            self.i += s.len();
            Some(())
        } else {
            None
        }
    }
    fn digits(&mut self) -> usize {
        let s = self.i;
        while self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
            self.i += 1;
        }
        self.i - s
    }
    fn number(&mut self) -> Option<()> {
        if self.peek() == Some(b'-') {
            self.i += 1;
        }
        match self.peek()? {
            b'0' => self.i += 1,
            b'1'..=b'9' => {
                self.digits();
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.i += 1;
            if self.digits() == 0 {
                return None;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        Some(())
    }
    /// A string token: returns its raw span including quotes.
    fn string(&mut self) -> Option<&'a [u8]> {
        let s = self.i;
        if self.peek()? != b'"' {
            return None;
        }
        self.i += 1;
        loop {
            let c = self.peek()?;
            self.i += 1;
            match c {
                b'"' => return Some(&self.b[s..self.i]),
                b'\\' => {
                    let e = self.peek()?;
                    self.i += 1;
                    match e {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        b'u' => {
                            for _ in 0..4 {
                                if !self.peek()?.is_ascii_hexdigit() {
                                    return None;
                                }
                                self.i += 1;
                            }
                        }
                        _ => return None,
                    }
                }
                0..=0x1f => return None,
                _ => {}
            }
        }
    }
    fn value(&mut self) -> Option<()> {
        self.ws();
        match self.peek()? {
            b'{' => {
                self.depth += 1;
                if self.depth > MAX_DEPTH {
                    return None;
                }
                self.i += 1;
                self.ws();
                if self.peek()? == b'}' {
                    self.i += 1;
                } else {
                    loop {
                        self.ws();
                        self.string()?;
                        self.ws();
                        if self.peek()? != b':' {
                            return None;
                        }
                        self.i += 1;
                        self.value()?;
                        self.ws();
                        match self.peek()? {
                            b',' => self.i += 1,
                            b'}' => {
                                self.i += 1;
                                break;
                            }
                            _ => return None,
                        }
                    }
                }
                self.depth -= 1;
            }
            b'[' => {
                self.depth += 1;
                if self.depth > MAX_DEPTH {
                    return None;
                }
                self.i += 1;
                self.ws();
                if self.peek()? == b']' {
                    self.i += 1;
                } else {
                    loop {
                        self.value()?;
                        self.ws();
                        match self.peek()? {
                            b',' => self.i += 1,
                            b']' => {
                                self.i += 1;
                                break;
                            }
                            _ => return None,
                        }
                    }
                }
                self.depth -= 1;
            }
            b'"' => {
                self.string()?;
            }
            b't' => self.lit(b"true")?,
            b'f' => self.lit(b"false")?,
            b'n' => self.lit(b"null")?,
            _ => self.number()?,
        }
        Some(())
    }
}

fn hex4(b: &[u8]) -> Option<u32> {
    let s = std::str::from_utf8(b.get(..4)?).ok()?;
    u32::from_str_radix(s, 16).ok()
}

/// Go's unquote of a JSON string token (quotes included): bad surrogates become U+FFFD.
pub fn unquote(t: &[u8]) -> String {
    let b = &t[1..t.len() - 1];
    let mut out = String::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c != b'\\' {
            // Copy a run of plain bytes (the input is a validated token, so UTF-8 where it came from &str).
            let s = i;
            while i < b.len() && b[i] != b'\\' {
                i += 1;
            }
            out.push_str(&String::from_utf8_lossy(&b[s..i]));
            continue;
        }
        let e = b[i + 1];
        i += 2;
        match e {
            b'b' => out.push('\u{8}'),
            b'f' => out.push('\u{c}'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => {
                let mut r = hex4(&b[i..]).unwrap_or(0xfffd);
                i += 4;
                if (0xd800..0xe000).contains(&r) {
                    // A surrogate: valid only as a high one followed by an escaped low one.
                    let mut ok = false;
                    if r < 0xdc00 && b.get(i) == Some(&b'\\') && b.get(i + 1) == Some(&b'u') {
                        if let Some(r2) = hex4(&b[i + 2..]) {
                            if (0xdc00..0xe000).contains(&r2) {
                                r = 0x10000 + ((r - 0xd800) << 10) + (r2 - 0xdc00);
                                i += 6;
                                ok = true;
                            }
                        }
                    }
                    if !ok {
                        r = 0xfffd;
                    }
                }
                out.push(char::from_u32(r).unwrap_or('\u{fffd}'));
            }
            other => out.push(other as char),
        }
    }
    out
}

/// Go's json.Compact: drops insignificant whitespace, keeps everything else as written.
fn compact(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut in_str = false;
    let mut esc = false;
    for &c in raw {
        if in_str {
            out.push(c);
            if esc {
                esc = false;
            } else if c == b'\\' {
                esc = true;
            } else if c == b'"' {
                in_str = false;
            }
        } else if !is_ws(c) {
            out.push(c);
            if c == b'"' {
                in_str = true;
            }
        }
    }
    out
}

/// PropValue: a top-level key of a JSON-ish properties string. Absent, null or unparsable is "";
/// strings unquoted; other values as their compact JSON text.
pub fn prop_value(props: &[u8], key: &str) -> String {
    if props.is_empty() {
        return String::new();
    }
    let mut p = P { b: props, i: 0, depth: 0 };
    p.ws();
    let start = p.i;
    if p.value().is_none() {
        return String::new();
    }
    // d.More(): anything but whitespace, ']' or '}' after the value refuses it.
    let end = p.i;
    p.ws();
    if let Some(c) = p.peek() {
        if c != b']' && c != b'}' {
            return String::new();
        }
    }
    if props[start] != b'{' {
        return String::new();
    }
    // Walk the (valid) object again; the last duplicate key wins.
    let mut q = P { b: &props[..end], i: start + 1, depth: 0 };
    let mut found: Option<&[u8]> = None;
    loop {
        q.ws();
        if q.peek() == Some(b'}') {
            break;
        }
        let k = q.string().unwrap();
        q.ws();
        q.i += 1; // ':'
        q.ws();
        let vs = q.i;
        q.value().unwrap();
        let v = &props[vs..q.i];
        if unquote(k) == key {
            found = Some(v);
        }
        q.ws();
        if q.peek() == Some(b',') {
            q.i += 1;
        }
    }
    let Some(raw) = found else { return String::new() };
    if raw.is_empty() || raw == b"null" {
        return String::new();
    }
    if raw[0] == b'"' {
        return unquote(raw);
    }
    String::from_utf8_lossy(&compact(raw)).into_owned()
}

/// json.Marshal of a string (HTML-safe escaping, as Go does by default).
pub fn write_string(out: &mut Vec<u8>, s: &[u8]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c < 0x80 {
            if c >= 0x20 && c != b'"' && c != b'\\' && c != b'<' && c != b'>' && c != b'&' {
                out.push(c);
            } else {
                out.push(b'\\');
                match c {
                    b'\\' | b'"' => out.push(c),
                    0x08 => out.push(b'b'),
                    0x0c => out.push(b'f'),
                    b'\n' => out.push(b'n'),
                    b'\r' => out.push(b'r'),
                    b'\t' => out.push(b't'),
                    _ => {
                        out.extend_from_slice(b"u00");
                        out.push(HEX[(c >> 4) as usize]);
                        out.push(HEX[(c & 15) as usize]);
                    }
                }
            }
            i += 1;
            continue;
        }
        let w = utf8_len(&s[i..]);
        if w == 0 {
            out.extend_from_slice(b"\\ufffd");
            i += 1;
            continue;
        }
        let ch = &s[i..i + w];
        if ch == "\u{2028}".as_bytes() || ch == "\u{2029}".as_bytes() {
            out.extend_from_slice(b"\\u202");
            out.push(HEX[(ch[2] & 15) as usize]);
        } else {
            out.extend_from_slice(ch);
        }
        i += w;
    }
    out.push(b'"');
}

/// Length of the valid UTF-8 sequence at the start of b, or 0.
fn utf8_len(b: &[u8]) -> usize {
    for w in 1..=4.min(b.len()) {
        if std::str::from_utf8(&b[..w]).is_ok() {
            return w;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn props() {
        let cases = [
            ("", "plan", ""),
            ("{}", "plan", ""),
            (r#"{"plan":"pro"}"#, "plan", "pro"),
            (r#"{"plan":"free","n":1}"#, "n", "1"),
            (r#"{"plan":null}"#, "plan", ""),
            (r#"{"n":12.5}"#, "n", "12.5"),
            (r#"{"x": {"y": 1}}"#, "x", r#"{"y":1}"#),
            (r#"{"x":[1, 2]}"#, "x", "[1,2]"),
            ("not json", "plan", ""),
            (r#"{"plan":"a\"b"}"#, "plan", "a\"b"),
            (r#"{"plan":"x\/y"}"#, "plan", "x/y"),
            (r#"{"plan":"pro"}}"#, "plan", "pro"),
            (r#"{"plan":"pro"} x"#, "plan", ""),
            (r#"{"plan":"pro","plan":"b"}"#, "plan", "b"),
            (r#"{"plan":"u"}"#, "plan", "u"),
            (r#"{"s":"\ud800x"}"#, "s", "\u{fffd}x"),
            (r#"[1,2]"#, "plan", ""),
            (r#"{"n":01}"#, "n", ""),
        ];
        for (p, k, want) in cases {
            assert_eq!(prop_value(p.as_bytes(), k), want, "{p} {k}");
        }
    }
    #[test]
    fn escape() {
        let mut o = vec![];
        write_string(&mut o, "a<b>&\"\\\n\u{1}\u{2028}é".as_bytes());
        assert_eq!(String::from_utf8(o).unwrap(), r#""a\u003cb\u003e\u0026\"\\\n\u0001\u2028é""#);
        let mut o = vec![];
        write_string(&mut o, b"\xff");
        assert_eq!(o, br#""\ufffd""#);
    }
}
