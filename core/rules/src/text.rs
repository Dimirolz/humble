//! Text as JavaScript sees it: the rules were first written there, and the Worker still measures and trims that way.

/// what trim and \s take for a space: Rust's own idea has U+0085 and lacks U+FEFF
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || c != '\u{85}' && c.is_whitespace()
}
/// String.prototype.trim
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}
/// at most n UTF-16 units, never half a character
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
