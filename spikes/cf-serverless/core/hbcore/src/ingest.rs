//! Ingest: tracker payload + request facts (UA, IP, geo, time, daily salt) -> one raw event.
//! Everything here is pure: the host supplies the facts it has (request.cf, headers, clock, salt).
use crate::event::{self, dim, Event, NDIMS};
use crate::json;
use crate::sha256::Sha256;
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;

pub struct Facts<'a> {
    pub body: &'a [u8],
    pub ua: &'a [u8],
    pub ip: &'a [u8],
    pub country: &'a [u8],
    pub city: &'a [u8],
    pub ts: i64,
    /// 32 hex chars: the salt of ts's UTC day
    pub salt: &'a [u8],
    /// allowlist; None accepts any site
    pub sites: Option<Vec<&'a [u8]>>,
    /// query parameters kept in the path (URL hygiene allow-list; utm_* are their own dimensions)
    pub keep: Vec<&'a [u8]>,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Url<'a> {
    pub host: &'a [u8],
    pub path: &'a [u8],
    pub query: &'a [u8],
}

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    if n.is_empty() {
        return Some(0);
    }
    h.windows(n.len()).position(|w| w == n)
}

fn find_any(h: &[u8], set: &[u8]) -> Option<usize> {
    h.iter().position(|c| set.contains(c))
}

pub fn parse_url(s: &[u8]) -> Url<'_> {
    let mut u = Url::default();
    let Some(i) = find(s, b"://") else { return u };
    let mut rest = &s[i + 3..];
    let hend = find_any(rest, b"/?#").unwrap_or(rest.len());
    let mut host = &rest[..hend];
    if let Some(i) = host.iter().rposition(|&c| c == b'@') {
        host = &host[i + 1..];
    }
    if let Some(i) = host.iter().rposition(|&c| c == b':') {
        match host.iter().rposition(|&c| c == b']') {
            Some(j) if j >= i => {}
            _ => host = &host[..i],
        }
    }
    u.host = host;
    rest = &rest[hend..];
    if let Some(i) = rest.iter().position(|&c| c == b'#') {
        rest = &rest[..i];
    }
    let qi = rest.iter().position(|&c| c == b'?').unwrap_or(rest.len());
    u.path = if qi == 0 { b"/" } else { &rest[..qi] };
    if qi < rest.len() {
        u.query = &rest[qi + 1..];
    }
    u
}

fn lower(s: &[u8]) -> Cow<'_, [u8]> {
    if !s.iter().any(|c| c.is_ascii_uppercase()) {
        return Cow::Borrowed(s);
    }
    Cow::Owned(s.to_ascii_lowercase())
}

fn hexval(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

fn url_decode(s: &[u8]) -> Cow<'_, [u8]> {
    if find_any(s, b"%+").is_none() {
        return Cow::Borrowed(s);
    }
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'+' {
            out.push(b' ');
        } else if s[i] == b'%' && i + 2 < s.len() && hexval(s[i + 1]).is_some() && hexval(s[i + 2]).is_some() {
            out.push(hexval(s[i + 1]).unwrap() * 16 + hexval(s[i + 2]).unwrap());
            i += 2;
        } else {
            out.push(s[i]);
        }
        i += 1;
    }
    if core::str::from_utf8(&out).is_err() || out.contains(&0) {
        return Cow::Borrowed(s);
    }
    Cow::Owned(out)
}

fn query_param<'a>(q: &'a [u8], key: &[u8]) -> Cow<'a, [u8]> {
    for kv in q.split(|&c| c == b'&') {
        let Some(eq) = kv.iter().position(|&c| c == b'=') else { continue };
        if &kv[..eq] == key {
            return url_decode(&kv[eq + 1..]);
        }
    }
    Cow::Borrowed(b"")
}

#[derive(Default, Debug)]
pub struct Ua<'a> {
    pub browser: &'static [u8],
    pub browser_version: &'a [u8],
    pub os: &'static [u8],
    pub os_version: Cow<'a, [u8]>,
}

fn token_after<'a>(s: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let i = find(s, key)?;
    let rest = &s[i + key.len()..];
    let e = find_any(rest, b" ;)").unwrap_or(rest.len());
    Some(&rest[..e])
}

fn underscores_to_dots(s: &[u8]) -> Cow<'_, [u8]> {
    if !s.contains(&b'_') {
        return Cow::Borrowed(s);
    }
    Cow::Owned(s.iter().map(|&c| if c == b'_' { b'.' } else { c }).collect())
}

/// A deliberately small UA parser: the 8 browsers and 6 OS families that cover nearly all blog
/// traffic. Order matters: Edge/Opera/Samsung/Yandex/Brave UAs also contain "Chrome/".
pub fn parse_ua(s: &[u8]) -> Ua<'_> {
    const BROWSERS: [(&[u8], &[u8]); 11] = [
        (b"Edg/", b"Edge"),
        (b"EdgA/", b"Edge"),
        (b"EdgiOS/", b"Edge"),
        (b"OPR/", b"Opera"),
        (b"SamsungBrowser/", b"Samsung Internet"),
        (b"YaBrowser/", b"Yandex"),
        (b"Brave/", b"Brave"),
        (b"Firefox/", b"Firefox"),
        (b"FxiOS/", b"Firefox"),
        (b"CriOS/", b"Chrome"),
        (b"Chrome/", b"Chrome"),
    ];
    let mut u = Ua::default();
    for (key, name) in BROWSERS {
        if let Some(v) = token_after(s, key) {
            u.browser = name;
            u.browser_version = v;
            break;
        }
    }
    if u.browser.is_empty() && find(s, b"Safari/").is_some() {
        if let Some(v) = token_after(s, b"Version/") {
            u.browser = b"Safari";
            u.browser_version = v;
        }
    }
    if let Some(v) = token_after(s, b"iPhone OS ").or_else(|| token_after(s, b"CPU OS ")) {
        u.os = b"iOS";
        u.os_version = underscores_to_dots(v);
    } else if let Some(v) = token_after(s, b"Android ") {
        u.os = b"Android";
        u.os_version = Cow::Borrowed(v);
    } else if let Some(v) = token_after(s, b"Windows NT ") {
        u.os = b"Windows";
        u.os_version = Cow::Borrowed(v);
    } else if let Some(v) = token_after(s, b"Mac OS X ") {
        u.os = b"macOS";
        u.os_version = underscores_to_dots(v);
    } else if let Some(i) = find(s, b"CrOS ") {
        u.os = b"ChromeOS";
        let mut it = s[i + 5..].split(|c| b" ;)".contains(c)).filter(|t| !t.is_empty());
        it.next(); // architecture
        u.os_version = Cow::Borrowed(it.next().unwrap_or(b""));
    } else if find(s, b"Linux").is_some() {
        u.os = b"Linux";
    }
    u
}

/// UA needles of bots, crawlers, link previews, HTTP libraries and automation (lowercase). "http" catches
/// every UA that carries a URL ("+http://...bot.html") and the libraries (okhttp, go-http-client,
/// python-httpx, apache-httpclient); no browser UA contains it.
const BOT_NEEDLES: [&[u8]; 30] = [
    b"bot", b"crawl", b"spider", b"slurp", b"headless", b"lighthouse", b"curl/", b"wget", b"python", b"go-http", b"preview",
    b"monitor", b"http", b"fetch", b"scrape", b"phantom", b"puppeteer", b"playwright", b"selenium", b"electron/", b"java/",
    b"axios", b"node", b"undici", b"externalhit", b"chatgpt", b"claude", b"perplexity", b"anthropic", b"pagespeed",
];

/// A bot by its UA: empty, without a browser's "Mozilla/" (or old Opera's "Opera/") prefix, or with a
/// needle. Needles are matched in the first 512 bytes, case-insensitively.
pub fn is_bot(ua: &[u8]) -> bool {
    if ua.is_empty() || !(ua.starts_with(b"Mozilla/") || ua.starts_with(b"Opera/")) {
        return true;
    }
    let mut buf = [0u8; 512];
    let n = ua.len().min(512);
    for (b, c) in buf.iter_mut().zip(&ua[..n]) {
        *b = c.to_ascii_lowercase();
    }
    BOT_NEEDLES.iter().any(|nd| find(&buf[..n], nd).is_some())
}

/// URL hygiene (M11) for the stored path: percent-decoded, trailing slashes merged ("/post/" = "/post";
/// "/" stays), then the allow-listed query parameters in their order of appearance, raw ("?page=2").
/// Every other query parameter is dropped (utm_* go to their own dimensions). The host is lowercased by
/// the caller. The oracle applies the same rule (oracle/hygiene.go).
pub fn clean_path<'a>(path: &'a [u8], query: &'a [u8], keep: &[&[u8]]) -> Cow<'a, [u8]> {
    let mut p = url_decode(path);
    let mut n = p.len();
    while n > 1 && p[n - 1] == b'/' {
        n -= 1;
    }
    if n < p.len() {
        p = match p {
            Cow::Borrowed(b) => Cow::Borrowed(&b[..n]),
            Cow::Owned(mut v) => {
                v.truncate(n);
                Cow::Owned(v)
            }
        };
    }
    if keep.is_empty() || query.is_empty() {
        return p;
    }
    let mut out: Option<Vec<u8>> = None;
    for kv in query.split(|&c| c == b'&') {
        let k = &kv[..kv.iter().position(|&c| c == b'=').unwrap_or(kv.len())];
        if k.is_empty() || k.starts_with(b"utm_") || !keep.contains(&k) {
            continue;
        }
        let o = out.get_or_insert_with(|| {
            let mut v = p.to_vec();
            v.push(b'?');
            v
        });
        if o.last() != Some(&b'?') {
            o.push(b'&');
        }
        o.extend_from_slice(kv);
    }
    match out {
        Some(v) => Cow::Owned(v),
        None => p,
    }
}

/// The page title (N7): whitespace trimmed and runs collapsed to one space, at most 300 bytes (on a
/// UTF-8 boundary). Empty: none.
pub fn clean_title(t: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(t.len().min(300));
    let mut space = false;
    for &c in t {
        if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(b' ');
            space = false;
        }
        out.push(c);
    }
    if out.len() > 300 {
        let mut n = 300;
        while n > 0 && (out[n] & 0xC0) == 0x80 {
            n -= 1;
        }
        out.truncate(n);
    }
    out
}

/// Visitor id: SHA-256(daily salt | site | 0 | IP | 0 | UA) truncated to 16 bytes. The salt lives in
/// D1, rotates at UTC midnight and is deleted after its day (plus the late-arrival window), so ids
/// cannot be linked across days and cannot be recomputed from a stored IP: neither the IP nor the
/// full UA is ever stored.
pub fn visitor_id(salt: &[u8; 16], ip: &[u8], ua: &[u8], site: &[u8]) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(salt);
    h.update(site);
    h.update(&[0]);
    h.update(ip);
    h.update(&[0]);
    h.update(ua);
    h.finish()[..16].try_into().unwrap()
}

pub fn parse_salt(hex: &[u8]) -> Option<[u8; 16]> {
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, o) in out.iter_mut().enumerate() {
        *o = hexval(hex[2 * i])? * 16 + hexval(hex[2 * i + 1])?;
    }
    Some(out)
}

struct Payload<'a> {
    d: &'a [u8],
    u: &'a [u8],
    r: Option<&'a [u8]>,
    s: Option<&'a [u8]>,
    n: Option<&'a [u8]>,
    t: Option<&'a [u8]>,
    /// token index of p (absent or null: None)
    p: Option<usize>,
}

fn payload<'d>(doc: &'d json::Doc) -> Result<Payload<'d>> {
    let [d, u, r, s, n, p, t] = doc.fields(0, ["d", "u", "r", "s", "n", "p", "t"])?;
    let pl = Payload {
        d: doc.str_or(d, b"")?,
        u: doc.str_or(u, b"")?,
        r: doc.opt_str(r)?,
        s: doc.opt_str(s)?,
        n: doc.opt_str(n)?,
        t: doc.opt_str(t)?,
        p: p.filter(|&i| !doc.is_null(i)),
    };
    if let Some(i) = pl.p {
        doc.check_dup_keys(i)?;
    }
    Ok(pl)
}

/// What ingest tells the host besides the record.
pub struct Built {
    pub day: i64,
    pub typ: u8,
    pub ts: i64,
    pub site: Vec<u8>,
    /// a pageview with a title: (stored path, cleaned title) for the host's titles table
    pub title: Option<(Vec<u8>, Vec<u8>)>,
}

/// The built event plus its storage (the event's strings borrow from the facts or from here).
pub fn build(f: &Facts, out: &mut Vec<u8>) -> Result<Built> {
    let doc = json::parse(f.body).map_err(|_| Error::BadPayload)?;
    let pl = payload(&doc).map_err(|_| Error::BadPayload)?;
    if pl.d.is_empty() || pl.u.is_empty() {
        return Err(Error::BadPayload);
    }
    if let Some(sites) = &f.sites {
        if !sites.iter().any(|s| *s == pl.d) {
            return Err(Error::UnknownSite);
        }
    }
    if is_bot(f.ua) {
        return Err(Error::Bot);
    }
    // the tracker always sends the screen class (from innerWidth): a hit without it was not sent by the
    // script running in a browser
    if !matches!(pl.s, Some(b"mobile" | b"tablet" | b"desktop" | b"laptop")) {
        return Err(Error::NoJs);
    }
    let salt = parse_salt(f.salt).ok_or(Error::BadSalt)?;
    let page = parse_url(pl.u);
    if page.host.is_empty() {
        return Err(Error::BadPayload);
    }
    let mut strs: [Cow<[u8]>; NDIMS] = Default::default();
    strs[dim::HOST] = lower(page.host);
    strs[dim::PATH] = clean_path(page.path, page.query, &f.keep);
    if let Some(r) = pl.r.filter(|r| !r.is_empty()) {
        let rf = parse_url(r);
        let rh = lower(rf.host);
        if *rh != *strs[dim::HOST] {
            // internal navigation is not a referral
            strs[dim::REF_PATH] = if rh.is_empty() { Cow::Borrowed(b"") } else { url_decode(rf.path) };
            strs[dim::REF_HOST] = rh;
        }
    }
    strs[dim::UTM_MEDIUM] = query_param(page.query, b"utm_medium");
    strs[dim::UTM_SOURCE] = query_param(page.query, b"utm_source");
    strs[dim::UTM_CAMPAIGN] = query_param(page.query, b"utm_campaign");
    strs[dim::UTM_CONTENT] = query_param(page.query, b"utm_content");
    strs[dim::UTM_TERM] = query_param(page.query, b"utm_term");
    strs[dim::COUNTRY] = Cow::Borrowed(f.country);
    strs[dim::CITY] = Cow::Borrowed(f.city);
    let ua = parse_ua(f.ua);
    strs[dim::OS] = Cow::Borrowed(ua.os);
    strs[dim::OS_VERSION] = ua.os_version;
    strs[dim::BROWSER] = Cow::Borrowed(ua.browser);
    strs[dim::BROWSER_VERSION] = Cow::Borrowed(ua.browser_version);
    if let Some(s) = pl.s {
        strs[dim::DEVICE] = Cow::Borrowed(match s {
            b"mobile" => b"mobile",
            b"tablet" => b"tablet",
            _ => b"desktop",
        });
    }
    let mut typ = event::TYPE_PAGEVIEW;
    if let Some(n) = pl.n.filter(|n| !n.is_empty() && *n != b"pageview") {
        typ = event::TYPE_CUSTOM;
        strs[dim::EVENT_NAME] = Cow::Borrowed(n);
        if let Some(p) = pl.p {
            strs[dim::PROPS] = match doc.str_at(p) {
                Some(s) => Cow::Borrowed(s),
                None => {
                    let mut b = Vec::new();
                    doc.stringify(p, &mut b);
                    Cow::Owned(b)
                }
            };
        }
    }
    let e = Event {
        typ,
        site: pl.d,
        ts: f.ts,
        user: visitor_id(&salt, f.ip, f.ua, pl.d),
        strs: core::array::from_fn(|i| &*strs[i]),
    };
    if !event::validate(&e) {
        return Err(Error::BadPayload);
    }
    event::encode(out, &e);
    let title = match pl.t {
        Some(t) if typ == event::TYPE_PAGEVIEW => Some(clean_title(t)).filter(|t| !t.is_empty()).map(|t| (e.strs[dim::PATH].to_vec(), t)),
        _ => None,
    };
    Ok(Built { day: event::day_of(e.ts), typ: e.typ, ts: e.ts, site: pl.d.to_vec(), title })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ua() {
        let u = parse_ua(b"Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1");
        assert_eq!(u.os, b"iOS");
        assert_eq!(&*u.os_version, b"17.2");
        assert_eq!(u.browser, b"Safari");
        let w = parse_ua(b"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.1");
        assert_eq!(w.browser, b"Edge");
        assert_eq!(w.browser_version, b"130.0.1");
        assert_eq!(&*w.os_version, b"10.0");
        let c = parse_ua(b"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36");
        assert_eq!(c.os, b"ChromeOS");
        assert_eq!(&*c.os_version, b"14541.0.0");
        let url = parse_url(b"https://A.example.com:8080/blog/x?utm_source=hn#top");
        assert_eq!(url.path, b"/blog/x");
        assert_eq!(url.query, b"utm_source=hn");
        assert_eq!(url.host, b"A.example.com");
        assert_eq!(parse_url(b"http://[::1]:80/").host, b"[::1]");
        assert_eq!(parse_url(b"http://[::1]/").host, b"[::1]");
        assert_eq!(&*url_decode(b"a%20b+c%zz%4"), b"a b c%zz%4");
        assert_eq!(&*url_decode(b"%00"), b"%00");
    }
}

#[cfg(test)]
mod v05 {
    use super::*;
    use alloc::vec;

    #[test]
    fn bots() {
        let chrome = b"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
        assert!(!is_bot(chrome));
        assert!(!is_bot(b"Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; id) Presto/2.12.423 Version/12.16"));
        assert!(!is_bot(b"Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1"));
        for b in [
            &b""[..],
            b"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            b"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
            b"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0",
            b"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36",
            b"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            b"Mozilla/5.0 (compatible; Claude-User/1.0)",
            b"python-requests/2.32",
            b"node",
            b"okhttp/4.12.0",
            b"Go-http-client/2.0",
            b"Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Electron/33.0.0 Safari/537.36",
            b"Dalvik/2.1.0 (Linux; U; Android 13; Pixel 7)",
            b"Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)", // only the "http" needle (a crawler's info URL)
        ] {
            assert!(is_bot(b), "{}", core::str::from_utf8(b).unwrap());
        }
    }

    #[test]
    fn hygiene() {
        let p = |u: &[u8], keep: &[&[u8]]| {
            let x = parse_url(u);
            clean_path(x.path, x.query, keep).into_owned()
        };
        assert_eq!(p(b"https://a.com/post/", &[]), b"/post");
        assert_eq!(p(b"https://a.com/post//?x=1", &[]), b"/post");
        assert_eq!(p(b"https://a.com/", &[]), b"/");
        assert_eq!(p(b"https://a.com", &[]), b"/");
        assert_eq!(p(b"https://a.com//", &[]), b"/");
        assert_eq!(p(b"https://a.com/a%20b/", &[]), b"/a b");
        assert_eq!(p(b"https://a.com/s/?q=x&fbclid=1&page=2&utm_source=hn", &[b"page", b"q", b"utm_source"]), b"/s?q=x&page=2");
        assert_eq!(p(b"https://a.com/s/?fbclid=1", &[b"page"]), b"/s");
        assert_eq!(p(b"https://a.com/s?page", &[b"page"]), b"/s?page");
        assert_eq!(clean_title(b"  A \n\t title  "), b"A title");
        assert_eq!(clean_title(b" \n "), b"");
        let long = "й".repeat(200);
        assert_eq!(clean_title(long.as_bytes()).len(), 300);
        let odd = ["a", &"й".repeat(200)].concat();
        let t = clean_title(odd.as_bytes());
        assert_eq!(t.len(), 299);
        assert!(core::str::from_utf8(&t).is_ok());
    }

    fn facts<'a>(body: &'a [u8], keep: Vec<&'a [u8]>) -> Facts<'a> {
        Facts { body, ua: b"Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Safari/537.36", ip: b"1.2.3.4", country: b"GE", city: b"", ts: 1_744_415_111_454_299, salt: b"00000000000000000000000000000000", sites: None, keep }
    }

    #[test]
    fn build_v05() {
        let mut out = Vec::new();
        assert_eq!(build(&facts(br#"{"d":"a.com","u":"https://a.com/"}"#, Vec::new()), &mut out).err(), Some(Error::NoJs));
        assert_eq!(build(&facts(br#"{"d":"a.com","u":"https://a.com/","s":"wide"}"#, Vec::new()), &mut out).err(), Some(Error::NoJs));
        let b = build(&facts(br#"{"d":"a.com","u":"https://A.COM/Post/?ref=x&page=3","s":"mobile","t":" Post \n title "}"#, vec![b"page"]), &mut out).unwrap();
        let (path, title) = b.title.unwrap();
        assert_eq!(path, b"/Post?page=3");
        assert_eq!(title, b"Post title");
        let e = event::decode(&out).unwrap();
        assert_eq!(e.strs[dim::HOST], b"a.com");
        assert_eq!(e.strs[dim::PATH], b"/Post?page=3");
        out.clear();
        let b = build(&facts(br#"{"d":"a.com","u":"https://a.com/x","s":"desktop","n":"Outbound Link: Click","p":{"url":"https://b.com/"},"t":"T"}"#, Vec::new()), &mut out).unwrap();
        assert!(b.title.is_none());
        out.clear();
        let b = build(&facts(br#"{"d":"a.com","u":"https://a.com/x","s":"desktop","t":""}"#, Vec::new()), &mut out).unwrap();
        assert!(b.title.is_none());
    }
}
