//! Port of src/core/traffic.ts: AI agent, bot or person. The name lists come from src/core/agentlist.ts (gen.mjs).
use crate::js::J;
use std::collections::HashMap;
use std::sync::OnceLock;

const LISTS: &str = include_str!("../data/agents.txt");
/// the neutral User-Agent an agent hit is parsed with (the core's bot rules are for hits that are not agents)
pub const PARSE_UA: &str = "Mozilla/5.0 (agent) Chrome/1.0";
const SIGNALS: [(&str, &str); 3] = [
    ("webdriver", "Automated browser (WebDriver)"),
    ("ua-rewritten", "Browser with a rewritten User-Agent"),
    ("signed-agent", "Signed agent (unknown signer)"),
];

struct Entry {
    id: &'static str,
    name: &'static str,
    class: u8,
    pats: Vec<(u8, &'static str)>,
}
struct Lists {
    before: &'static str,
    after: &'static str,
    entries: Vec<Entry>,
    /// (entry, pattern in it) by the `slot` of the pattern's first two bytes
    pairs: Vec<Vec<(usize, usize)>>,
    /// the patterns to try on every name: regular expressions, and any of a single byte
    always: Vec<(usize, usize)>,
    signers: HashMap<&'static str, &'static str>,
    labels: HashMap<&'static str, &'static str>,
}

const SLOTS: usize = 1024;
fn slot(a: u8, b: u8) -> usize {
    (a as usize * 31 + b as usize) % SLOTS
}

fn lists() -> &'static Lists {
    static L: OnceLock<Lists> = OnceLock::new();
    L.get_or_init(|| {
        let mut l = Lists { before: " \t;(,+", after: "/ \t;),", entries: vec![], pairs: vec![vec![]; SLOTS], always: vec![], signers: HashMap::new(), labels: HashMap::new() };
        for line in LISTS.lines() {
            let f: Vec<&'static str> = line.split('\u{2}').collect();
            match (f[0], &f[1..]) {
                ("before", [x]) => l.before = x,
                ("after", [x]) => l.after = x,
                ("signer", [h, id]) => drop(l.signers.insert(h, id)),
                ("label", [id, name]) => drop(l.labels.insert(id, name)),
                ("name", [id, name, class, pats]) => l.entries.push(Entry {
                    id,
                    name: if name.is_empty() { id } else { name },
                    class: class.as_bytes()[0],
                    pats: pats.split('\u{1}').map(|p| (p.as_bytes()[0], &p[1..])).collect(),
                }),
                _ => {}
            }
        }
        for (i, e) in l.entries.iter().enumerate() {
            for (k, (m, t)) in e.pats.iter().enumerate() {
                match t.as_bytes() {
                    [a, b, ..] if *m != b'r' => l.pairs[slot(*a, *b)].push((i, k)),
                    _ => l.always.push((i, k)),
                }
            }
        }
        l
    })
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

fn find(m: u8, t: &str, ua: &str, l: &Lists) -> Option<(usize, usize)> {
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
                ua[..at].chars().next_back().is_none_or(|c| l.before.contains(c))
                    && if m == b'v' { next == Some('/') } else { next.is_none_or(|c| l.after.contains(c)) }
            }
        };
        if ok {
            return Some((at, end));
        }
        from = at + ua[at..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// The listed name a User-Agent declares: a match inside a longer one gives way to it, a generic tool (class G or
/// H) gives way to a named product, then the longest match wins.
fn name_of(ua: &str) -> Option<&'static Entry> {
    if ua.is_empty() {
        return None;
    }
    let l = lists();
    // Which patterns are in the name at all? Asked from the name's side: at each place only those that start with its two
    // bytes. Going through all 760 patterns for every page view took longer than parsing it.
    let mut may = l.always.clone();
    for (at, b) in ua.as_bytes().windows(2).enumerate() {
        may.extend(l.pairs[slot(b[0], b[1])].iter().filter(|(e, p)| ua.as_bytes()[at..].starts_with(l.entries[*e].pats[*p].1.as_bytes())));
    }
    may.sort_unstable();
    may.dedup();
    let mut hits: Vec<(&'static Entry, (usize, usize))> = Vec::new();
    for one in may.chunk_by(|a, b| a.0 == b.0) {
        let e = &l.entries[one[0].0];
        let mut best: Option<(usize, usize)> = None;
        for (m, t) in one.iter().map(|x| &e.pats[x.1]) {
            if let Some(s) = find(*m, t, ua, l) {
                if best.is_none_or(|b| s.1 - s.0 > b.1 - b.0) {
                    best = Some(s);
                }
            }
        }
        hits.extend(best.map(|b| (e, b)));
    }
    let inside = |a: (usize, usize), b: (usize, usize)| b.0 <= a.0 && a.1 <= b.1 && b.1 - b.0 > a.1 - a.0;
    let mut hs: Vec<_> = hits.iter().filter(|h| !hits.iter().any(|o| inside(h.1, o.1))).collect();
    if hs.iter().any(|h| !b"GH".contains(&h.0.class)) {
        hs.retain(|h| !b"GH".contains(&h.0.class));
    }
    hs.sort_by(|a, b| (b.1 .1 - b.1 .0).cmp(&(a.1 .1 - a.1 .0)).then(a.0.id.cmp(b.0.id)));
    hs.first().map(|h| h.0)
}

/// the display name of an agent or bot id
pub fn label(id: &str) -> String {
    let l = lists();
    SIGNALS.iter().find(|x| x.0 == id).map(|x| x.1).or_else(|| l.labels.get(id).copied()).or_else(|| l.entries.iter().find(|e| e.id == id).map(|e| e.name)).unwrap_or(id).to_string()
}

/// the agent operator a Signature-Agent header names (Web Bot Auth: a quoted https URL)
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
    Some(host.and_then(|h| lists().signers.get(h).copied()).unwrap_or("signed-agent"))
}

/// Some((agent id, how it was recognised)), or None: the bot rules decide, then a person
pub fn classify(ua: &str, body: &J, signature: &str) -> Option<(&'static str, &'static str)> {
    if !matches!(body.s("s"), "mobile" | "tablet" | "desktop" | "laptop") {
        return None; // no JavaScript: a bot by the core's rules
    }
    let n = name_of(ua);
    if let Some(e) = n.filter(|e| e.class == b'A') {
        return Some((e.id, "ua"));
    }
    if let Some(s) = signer(signature) {
        return Some((s, "signature"));
    }
    if let Some(e) = n.filter(|e| e.class == b'G') {
        return Some((e.id, "ua"));
    }
    let w = (body.get("w").and_then(J::num).unwrap_or(0.0) % 4_294_967_296.0) as i64; // as JavaScript's & takes it
    if w & 1 != 0 {
        return Some(("webdriver", "webdriver"));
    }
    (w & 2 != 0).then_some(("ua-rewritten", "ua-rewritten"))
}

/// the drop reason with the bot's listed name when it has one: "ua/gptbot"
pub fn named(reason: &str, ua: &str) -> String {
    name_of(ua).map_or_else(|| reason.to_string(), |e| format!("{reason}/{}", e.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_regex_is_known() {
        // a sample each regular expression must match; a new one in the lists has no sample and fails here
        let samples = ["x ChatGPT/1 Electron", "Claude/1 b Electron/3", "x Synapse (bot", "z AppleWebKit/537.36", "Cursor/1.2 (", "opencode-1", "got (x", "Pinterest/0.2", "colly - x", "Java/17", "MiniMaxAgent/1", "Viber 2",
            "WhatsApp/2", "curl", "n8n", "node", "Ruby"];
        for e in &lists().entries {
            for (m, t) in &e.pats {
                assert!(*m != b'r' || samples.iter().any(|s| regex(t, s).is_some()), "unknown regular expression {t}");
            }
        }
        assert!(lists().entries.len() > 500);
    }
    #[test]
    fn classes() {
        let b = J::parse(br#"{"s":"desktop"}"#).unwrap();
        let chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
        assert_eq!(classify(chrome, &b, ""), None);
        assert_eq!(classify(chrome, &b, "\"https://chatgpt.com\"").unwrap().1, "signature");
        assert_eq!(classify(chrome, &J::parse(br#"{"s":"desktop","w":1}"#).unwrap(), ""), Some(("webdriver", "webdriver")));
        assert_eq!(classify(&chrome.replace("Chrome/", "HeadlessChrome/"), &b, "").unwrap().1, "ua");
        assert_eq!(classify("GPTBot/1.0", &J::parse(b"{}").unwrap(), ""), None);
        assert_eq!(named("ua", "Mozilla/5.0 (compatible; GPTBot/1.2)"), "ua/gptbot");
        assert_eq!(named("ua", chrome), "ua");
    }
}
