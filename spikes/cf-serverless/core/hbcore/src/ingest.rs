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

pub fn is_bot(ua: &[u8]) -> bool {
    if ua.is_empty() {
        return true;
    }
    const NEEDLES: [&[u8]; 12] = [b"bot", b"crawl", b"spider", b"slurp", b"headless", b"lighthouse", b"curl/", b"wget", b"python", b"go-http", b"preview", b"monitor"];
    let mut buf = [0u8; 512];
    let n = ua.len().min(512);
    for (b, c) in buf.iter_mut().zip(&ua[..n]) {
        *b = c.to_ascii_lowercase();
    }
    NEEDLES.iter().any(|nd| find(&buf[..n], nd).is_some())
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
    /// token index of p (absent or null: None)
    p: Option<usize>,
}

fn payload<'d>(doc: &'d json::Doc) -> Result<Payload<'d>> {
    let [d, u, r, s, n, p] = doc.fields(0, ["d", "u", "r", "s", "n", "p"])?;
    let pl = Payload {
        d: doc.str_or(d, b"")?,
        u: doc.str_or(u, b"")?,
        r: doc.opt_str(r)?,
        s: doc.opt_str(s)?,
        n: doc.opt_str(n)?,
        p: p.filter(|&i| !doc.is_null(i)),
    };
    if let Some(i) = pl.p {
        doc.check_dup_keys(i)?;
    }
    Ok(pl)
}

/// The built event plus its storage (the event's strings borrow from the facts or from here).
pub fn build(f: &Facts, out: &mut Vec<u8>) -> Result<(i64, u8, i64, Vec<u8>)> {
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
    let salt = parse_salt(f.salt).ok_or(Error::BadSalt)?;
    let page = parse_url(pl.u);
    if page.host.is_empty() {
        return Err(Error::BadPayload);
    }
    let mut strs: [Cow<[u8]>; NDIMS] = Default::default();
    strs[dim::HOST] = lower(page.host);
    strs[dim::PATH] = url_decode(page.path);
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
            b"desktop" | b"laptop" => b"desktop",
            _ => b"",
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
    Ok((event::day_of(e.ts), e.typ, e.ts, pl.d.to_vec()))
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
