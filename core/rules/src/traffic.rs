//! Three classes of traffic: bots, AI agents, people. An agent's hit never becomes an event, so the numbers about people
//! never include agents.
//!
//! The rules, in order:
//!   1. no sign of JavaScript (no screen class `s`, which only the tracker sends): not an agent. hbcore's rules decide (a
//!      bot: `ua` or `nojs`), and a listed name rides on the reason (ua/gptbot, nojs/chatgpt-user).
//!   2. a named agent: the User-Agent matches a listed AI product or automated browser (agents.rs); a specific name beats a
//!      generic tool (Headless Chrome, Playwright).
//!   3. a Web Bot Auth signer: a `Signature-Agent` header names a listed agent operator (chatgpt.com, ...). Not verified: a
//!      forged one only makes a hit count as an agent, never as a person.
//!   4. the tracker's automation signals (`w`, a bit set): 1 = navigator.webdriver (WebDriver, CDP-launched or headless
//!      Chrome), 2 = the User-Agent was rewritten (Chromium's userAgentData brands are empty or name another version than
//!      navigator.userAgent: an override by CDP or by --user-agent).
//!   5. otherwise hbcore's bot rules, then the network (networks.rs), and then a person.
//! Names are only ever ids of the lists or the signals below, so the stored counters have a bounded set of names.
use crate::agents::{LABELS, NAMES, SIGNERS, TOKEN_AFTER, TOKEN_BEFORE};
use crate::text::{cut16, trim};
use alloc::string::String;
use alloc::vec::Vec;
use hbcore::event::{self, dim, TYPE_CUSTOM};
use hbcore::ingest::{self, Built, Facts};
use hbcore::json::{Doc, Tok};
use hbcore::{json, Error, Result};

/// the signals: an agent's id and name when nothing more specific is known
const SIGNALS: [(&str, &str); 3] = [
    ("webdriver", "Automated browser (WebDriver)"),
    ("ua-rewritten", "Browser with a rewritten User-Agent"),
    ("signed-agent", "Signed agent (unknown signer)"),
];
/// the neutral User-Agent an agent's hit is read with: hbcore's bot rules are for hits that are not agents
const AGENT_UA: &[u8] = b"Mozilla/5.0 (agent) Chrome/1.0";

/// What becomes of one hit.
pub enum Sorted {
    /// counted beside the events
    Agent(AgentHit),
    /// only counted, by reason: ua, nojs or asn, with a listed bot's id after a slash
    Bot { site: String, reason: String, why: &'static str },
    /// an event; its record is in `rec`
    Person(Built),
}
pub struct AgentHit {
    pub id: &'static str,
    /// how it was recognised: ua, signature, webdriver, ua-rewritten
    pub via: &'static str,
    pub site: String,
    /// a custom event, not a view
    pub event: bool,
    /// the stored path of a view, the name of an event
    pub key: String,
    /// a view's page title
    pub title: Option<String>,
}

// Two traffic rules are not here but in hbcore (core/hbcore/src/ingest.rs), which applies them while it reads the hit: the
// words that make a User-Agent a bot's (BOT_NEEDLES), and that a hit without a screen class came without JavaScript.

/// Sorts one hit of the tracker. An error: it does not count at all (no such site, not the tracker's body).
/// `signature`: the Signature-Agent header; `bot_network`: the address belongs to a network whose hits are bots.
/// The salt only changes the visitor's id in `rec`.
pub fn sort(f: &Facts, signature: &str, bot_network: bool, rec: &mut Vec<u8>) -> Result<Sorted> {
    let doc = json::parse(f.body).map_err(|_| Error::BadPayload)?;
    let ua = core::str::from_utf8(f.ua).unwrap_or("");
    if let Some((id, via)) = agent(ua, &doc, signature) {
        let b = ingest::build(&Facts { ua: AGENT_UA, sites: f.sites.clone(), keep: f.keep.clone(), ..*f }, rec)?;
        let e = event::decode(rec)?;
        let event = b.typ == TYPE_CUSTOM;
        let key = if event { cut16(text(e.strs[dim::EVENT_NAME]), 200) } else { text(e.strs[dim::PATH]) };
        let title = b.title.as_ref().map(|t| text(&t.1)).filter(|t| !trim(t).is_empty());
        return Ok(Sorted::Agent(AgentHit { id, via, site: text(&b.site).into(), event, key: key.into(), title: title.map(String::from) }));
    }
    match ingest::build(f, rec) {
        Ok(b) if bot_network => Ok(Sorted::Bot { site: text(&b.site).into(), reason: "asn".into(), why: Error::Bot.name() }),
        Ok(b) => Ok(Sorted::Person(b)),
        // hbcore checked the site before its bot rules
        Err(e @ (Error::Bot | Error::NoJs)) => {
            let [d] = doc.fields(0, ["d"])?;
            let reason = if e == Error::Bot { "ua" } else { "nojs" };
            Ok(Sorted::Bot { site: text(doc.str_or(d, b"")?).into(), reason: name_of(ua).map_or_else(|| reason.into(), |n| [reason, "/", n.id].concat()), why: e.name() })
        }
        Err(e) => Err(e),
    }
}
fn text(b: &[u8]) -> &str {
    core::str::from_utf8(b).unwrap_or("") // hbcore's JSON reader has checked it
}

/// (the agent's id, how it was recognised), or None: a bot or a person
fn agent(ua: &str, doc: &Doc, signature: &str) -> Option<(&'static str, &'static str)> {
    if !matches!(last(doc, b"s").and_then(|i| doc.str_at(i)), Some(b"mobile" | b"tablet" | b"desktop" | b"laptop")) {
        return None;
    }
    let n = name_of(ua);
    if let Some(n) = n.as_ref().filter(|n| n.class == b'A') {
        return Some((n.id, "ua"));
    }
    if let Some(s) = signer(signature) {
        return Some((s, "signature"));
    }
    if let Some(n) = n.as_ref().filter(|n| n.class == b'G') {
        return Some((n.id, "ua"));
    }
    let w = match last(doc, b"w").map(|i| doc.toks[i]) {
        Some(Tok::Num(a, b)) => text(&doc.src[a as usize..b as usize]).parse().unwrap_or(0.0),
        _ => 0.0,
    };
    let w = (w % 4_294_967_296.0) as i64; // as JavaScript's & takes a number
    if w & 1 != 0 {
        return Some(("webdriver", "webdriver"));
    }
    (w & 2 != 0).then_some(("ua-rewritten", "ua-rewritten"))
}
/// the value of a field of the body; of a repeated one the last, as JSON.parse has it
fn last(doc: &Doc, key: &[u8]) -> Option<usize> {
    let Tok::ObjBegin(end) = doc.toks[0] else { return None };
    let (mut at, mut found) = (1, None);
    while at < end as usize {
        if doc.str_at(at) == Some(key) {
            found = Some(at + 1);
        }
        at = doc.skip(at + 1);
    }
    found
}

/// the agent operator a Signature-Agent header names (RFC 9421 / Web Bot Auth: a quoted https URL)
fn signer(h: &str) -> Option<&'static str> {
    if h.is_empty() {
        return None;
    }
    let low = h.to_ascii_lowercase();
    // the first "https://" with a host character after it
    let host = low.match_indices("https://").find_map(|(i, _)| {
        let r = &low[i + 8..];
        let n = r.bytes().take_while(|c| c.is_ascii_alphanumeric() || b".-".contains(c)).count();
        (n > 0).then(|| &r[..n])
    });
    Some(host.and_then(|h| SIGNERS.iter().find(|s| s.0 == h)).map_or("signed-agent", |s| s.1))
}

/// what people call an agent or a bot, by its id
pub fn label(id: &str) -> &str {
    let named = SIGNALS.iter().chain(LABELS).find(|x| x.0 == id).map(|x| x.1);
    named.or_else(|| (0..LINES.len()).map(name).find(|n| n.id == id).map(|n| n.called)).unwrap_or(id)
}

// ---- the names

/// one line of `NAMES`
struct Name {
    id: &'static str,
    called: &'static str,
    class: u8,
}
fn name(line: usize) -> Name {
    let mut f = NAMES[LINES[line] as usize..].splitn(4, '|');
    let mut next = || f.next().unwrap_or("");
    let (id, called, class) = (next(), next(), next());
    Name { id, called: if called.is_empty() { id } else { called }, class: class.as_bytes()[0] }
}

const TEXT: &[u8] = NAMES.as_bytes();
const fn count(c: u8) -> usize {
    let (mut n, mut i) = (0, 0);
    while i < TEXT.len() {
        n += (TEXT[i] == c) as usize;
        i += 1;
    }
    n
}
/// where each line begins
static LINES: [u16; count(b'\n')] = {
    let (mut l, mut n, mut i) = ([0; count(b'\n')], 1, 0);
    while n < l.len() {
        if TEXT[i] == b'\n' {
            l[n] = i as u16 + 1;
            n += 1;
        }
        i += 1;
    }
    l
};
const PATTERNS: usize = count(b'|') - 2 * count(b'\n');

/// The patterns by the `slot` of their first two bytes, made at build time: which patterns are in a User-Agent at all is
/// asked from its side, at each place only those that may start there. Going through all of them for every view took
/// longer than reading the view. One more slot has those to try always: regular expressions, and any of a single byte.
struct Index {
    /// where a slot's patterns begin in `pats`; they end where the next slot begins
    first: [u16; SLOTS + 2],
    /// where in the text each pattern is
    pats: [u16; PATTERNS],
}
const SLOTS: usize = 1024;
static INDEX: Index = index();

const fn slot(a: u8, b: u8) -> usize {
    (a as usize * 31 + b as usize) % SLOTS
}
/// of the pattern that is at `at` in the text
const fn slot_of(at: usize) -> usize {
    if TEXT[at] == b'r' || matches!(TEXT[at + 2], b'|' | b'\n') { SLOTS } else { slot(TEXT[at + 1], TEXT[at + 2]) }
}
/// where the next pattern after `at` is: behind the third `|` of its line or a later one
const fn next_pattern(mut at: usize) -> usize {
    let mut bars = if at == 0 { 0 } else { 3 };
    loop {
        if TEXT[at] == b'\n' {
            bars = 0;
        } else if TEXT[at] == b'|' {
            bars += 1;
            if bars >= 3 {
                return at + 1;
            }
        }
        at += 1;
    }
}
const fn index() -> Index {
    assert!(TEXT.len() < 65536);
    let mut x = Index { first: [0; SLOTS + 2], pats: [0; PATTERNS] };
    // how many patterns each slot has, then where each slot begins, then the patterns
    let (mut i, mut at) = (0, 0);
    while i < PATTERNS {
        at = next_pattern(at);
        x.first[slot_of(at) + 1] += 1;
        i += 1;
    }
    i = 0;
    while i <= SLOTS {
        x.first[i + 1] += x.first[i];
        i += 1;
    }
    let mut free = x.first;
    (i, at) = (0, 0);
    while i < PATTERNS {
        at = next_pattern(at);
        let s = slot_of(at);
        x.pats[free[s] as usize] = at as u16;
        free[s] += 1;
        i += 1;
    }
    x
}
fn in_slot(s: usize) -> &'static [u16] {
    &INDEX.pats[INDEX.first[s] as usize..INDEX.first[s + 1] as usize]
}
/// (mode, text) of the pattern that is at `at` in the text
fn pattern(at: u16) -> (u8, &'static str) {
    let t = &NAMES[at as usize + 1..];
    (TEXT[at as usize], &t[..t.find(['|', '\n']).unwrap_or(t.len())])
}

/// is the pattern that is at `at` in the text at the start of `s`? Byte by byte: nearly every one differs early
fn starts(s: &[u8], at: u16) -> bool {
    let mut p = TEXT[at as usize + 1..].iter().take_while(|c| !matches!(c, b'|' | b'\n'));
    let mut s = s.iter();
    p.all(|c| s.next() == Some(c))
}

fn alnum_before(ua: &str, i: usize) -> bool {
    i > 0 && ua.as_bytes()[i - 1].is_ascii_alphanumeric()
}
/// The few regular expressions of the lists, by hand; a new one fails the test below.
fn regex(re: &str, ua: &str) -> Option<(usize, usize)> {
    let word = |lit: &str| ua.match_indices(lit).map(|x| x.0).find(|&i| !alnum_before(ua, i));
    // "Name/ ... Electron": greedy, up to the last Electron on the line
    let electron = |lit: &str| {
        ua.match_indices(lit).map(|x| x.0).filter(|&i| !alnum_before(ua, i)).find_map(|i| {
            let line = ua[i..].split('\n').next().unwrap_or("");
            line[lit.len()..].rfind("Electron").map(|e| (i, i + lit.len() + e + 8))
        })
    };
    let start = |lit: &str| ua.starts_with(lit).then_some((0, lit.len()));
    let whole = |lit: &str| (ua == lit).then_some((0, lit.len()));
    match re {
        r"(?<![A-Za-z0-9])(?:ChatGPT/.*Electron)" => electron("ChatGPT/"),
        r"(?<![A-Za-z0-9])(?:Claude/.*Electron)" => electron("Claude/"),
        r"(?<![A-Za-z0-9])(?:Synapse \(bot)" => word("Synapse (bot").map(|i| (i, i + 12)),
        r"(?<![A-Za-z0-9])(?:AppleWebKit/537\.36$)" => {
            let i = ua.len().checked_sub(18).filter(|&i| ua.is_char_boundary(i) && &ua[i..] == "AppleWebKit/537.36")?;
            (!alnum_before(ua, i)).then_some((i, ua.len()))
        }
        r"^Cursor/[0-9.]+ \(" => {
            let n = ua.strip_prefix("Cursor/")?.bytes().take_while(|c| c.is_ascii_digit() || *c == b'.').count();
            (n > 0 && ua[7 + n..].starts_with(" (")).then_some((0, 9 + n))
        }
        r"^opencode[/-]" => ua.strip_prefix("opencode").filter(|r| r.starts_with(['/', '-'])).map(|_| (0, 9)),
        r"^got \(" => start("got ("),
        r"^Pinterest/0\." => start("Pinterest/0."),
        r"^colly" => start("colly"),
        r"^Java/" => start("Java/"),
        r"^MiniMaxAgent" => start("MiniMaxAgent"),
        r"^Viber" => start("Viber"),
        r"^WhatsApp/" => start("WhatsApp/"),
        r"^curl$" => whole("curl"),
        r"^n8n$" => whole("n8n"),
        r"^node$" => whole("node"),
        r"^Ruby$" => whole("Ruby"),
        _ => None,
    }
}

fn find(m: u8, t: &str, ua: &str) -> Option<(usize, usize)> {
    match m {
        b'e' => return (ua == t).then_some((0, ua.len())),
        b'p' => return ua.starts_with(t).then_some((0, t.len())),
        b'r' => return regex(t, ua),
        _ => {}
    }
    let mut from = 0;
    while let Some(i) = ua.get(from..).and_then(|u| u.find(t)) {
        let (at, end) = (from + i, from + i + t.len());
        let next = ua[end..].chars().next();
        let ok = match m {
            b'w' => !alnum_before(ua, at),
            _ => {
                ua[..at].chars().next_back().is_none_or(|c| TOKEN_BEFORE.contains(c))
                    && if m == b'v' { next == Some('/') } else { next.is_none_or(|c| TOKEN_AFTER.contains(c)) }
            }
        };
        if ok {
            return Some((at, end));
        }
        from = at + ua[at..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// The listed name a User-Agent declares: a match inside a longer one gives way to it (Googlebot-Image over Googlebot), a
/// generic tool (class G or H) gives way to a named product, then the longest match wins.
fn name_of(ua: &str) -> Option<Name> {
    let mut may = in_slot(SLOTS).to_vec(); // in the order of the text, each once
    for (at, b) in ua.as_bytes().windows(2).enumerate() {
        for p in in_slot(slot(b[0], b[1])).iter().filter(|p| starts(&ua.as_bytes()[at..], **p)) {
            if let Err(i) = may.binary_search(p) {
                may.insert(i, *p);
            }
        }
    }
    // (the name's line, where its longest match is)
    let mut hits: Vec<(usize, (usize, usize))> = Vec::new();
    for at in may {
        let (mode, t) = pattern(at);
        let Some(s) = find(mode, t, ua) else { continue };
        let line = LINES.partition_point(|l| *l <= at) - 1;
        match hits.last_mut().filter(|h| h.0 == line) {
            Some(h) if s.1 - s.0 > h.1 .1 - h.1 .0 => h.1 = s,
            Some(_) => {}
            None => hits.push((line, s)),
        }
    }
    let inside = |a: (usize, usize), b: (usize, usize)| b.0 <= a.0 && a.1 <= b.1 && b.1 - b.0 > a.1 - a.0;
    let mut hs: Vec<(Name, usize)> = hits.iter().filter(|h| !hits.iter().any(|o| inside(h.1, o.1))).map(|h| (name(h.0), h.1 .1 - h.1 .0)).collect();
    if hs.iter().any(|h| !b"GH".contains(&h.0.class)) {
        hs.retain(|h| !b"GH".contains(&h.0.class));
    }
    hs.into_iter().min_by(|a, b| b.1.cmp(&a.1).then(a.0.id.cmp(b.0.id))).map(|h| h.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_regex_is_known() {
        // a sample each regular expression must match; a new one in the lists has no sample and fails here
        let samples = ["x ChatGPT/1 Electron", "Claude/1 b Electron/3", "x Synapse (bot", "z AppleWebKit/537.36", "Cursor/1.2 (", "opencode-1", "got (x", "Pinterest/0.2", "colly - x", "Java/17", "MiniMaxAgent/1", "Viber 2",
            "WhatsApp/2", "curl", "n8n", "node", "Ruby"];
        for (mode, t) in INDEX.pats.iter().map(|p| pattern(*p)) {
            assert!(mode != b'r' || samples.iter().any(|s| regex(t, s).is_some()), "unknown regular expression {t}");
        }
    }
    #[test]
    fn the_index_has_every_pattern() {
        let mut all = INDEX.pats.to_vec();
        all.sort_unstable();
        let want: Vec<&str> = NAMES.lines().flat_map(|l| l.split('|').skip(3)).collect();
        assert_eq!(all.iter().map(|p| &NAMES[*p as usize..][..1 + pattern(*p).1.len()]).collect::<Vec<_>>(), want);
        assert_eq!(LINES.len(), NAMES.lines().count());
        assert_eq!(name(LINES.len() - 1).id, NAMES.lines().last().unwrap().split('|').next().unwrap());
    }
}
