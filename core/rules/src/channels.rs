//! Channels: the one mapping from a hit's referrer host and utm_medium to a channel.
//!
//! Rules, per hit:
//!   1. a non-empty utm_medium decides (`of_medium`): a known one its channel, else Referral (somebody tagged a link);
//!   2. otherwise the referrer host (`of_host`): AI assistants, Email, Search, Social by the lists below (the host or any
//!      subdomain of it, so www./m./l. need no rule; Google/Yandex/... on any country domain), else Referral;
//!   3. no utm_medium and no referrer host: Direct.
use crate::text::trim;
use alloc::string::String;
use alloc::vec::Vec;

pub const CHANNELS: [&str; 7] = ["Direct", "Search", "Social", "Email", "AI assistants", "Referral", "Paid"];

const AI: &[&str] = &[
    "chatgpt.com", "chat.openai.com", "openai.com", "perplexity.ai", "claude.ai", "gemini.google.com", "bard.google.com",
    "copilot.microsoft.com", "copilot.cloud.microsoft", "you.com", "phind.com", "poe.com", "chat.deepseek.com", "deepseek.com",
    "meta.ai", "grok.com", "chat.mistral.ai", "chat.qwen.ai", "kimi.com", "kimi.moonshot.cn", "duck.ai",
];
const EMAIL: &[&str] = &[
    "mail.google.com", "inbox.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com", "mail.yahoo.com",
    "mail.proton.me", "mail.yandex.ru", "e.mail.ru", "mail.aol.com", "mail.zoho.com", "app.fastmail.com", "mail.tutanota.com", "app.tuta.com",
    "mail.ru", "mail.163.com", "mail.qq.com", "gmx.net", "web.de",
];
const SEARCH: &[&str] = &[
    "bing.com", "duckduckgo.com", "search.yahoo.com", "yahoo.com", "baidu.com", "ecosia.org", "search.brave.com", "kagi.com",
    "startpage.com", "qwant.com", "naver.com", "seznam.cz", "sogou.com", "so.com", "ask.com", "search.aol.com", "yep.com", "mojeek.com",
    "presearch.com", "search.naver.com", "daum.net", "petalsearch.com", "metager.org", "swisscows.com", "lite.duckduckgo.com",
];
const SOCIAL: &[&str] = &[
    "facebook.com", "fb.com", "instagram.com", "t.co", "twitter.com", "x.com", "linkedin.com", "lnkd.in", "reddit.com",
    "news.ycombinator.com", "pinterest.com", "youtube.com", "youtu.be", "tiktok.com", "threads.net", "threads.com", "bsky.app", "mastodon.social",
    "mastodon.online", "fosstodon.org", "hachyderm.io", "vk.com", "ok.ru", "t.me", "telegram.org", "wa.me", "whatsapp.com", "discord.com",
    "quora.com", "lobste.rs", "tumblr.com", "snapchat.com", "tildes.net", "lemmy.world", "weibo.com", "xing.com", "habr.com", "dev.to", "producthunt.com",
];

/// Lower case, as far as the lists can tell: they are ASCII, and the Kelvin sign is the only other letter whose lower case
/// is an ASCII one. So the module needs no table of Unicode.
fn lower(s: &str) -> String {
    s.chars().map(|c| if c == '\u{212a}' { 'k' } else { c.to_ascii_lowercase() }).collect()
}
fn in_list(h: &str, list: &[&str]) -> bool {
    list.iter().any(|d| h.strip_suffix(d).is_some_and(|r| r.is_empty() || r.ends_with('.')))
}
/// (^|\.)NAME\.[a-z]{2,3}(\.[a-z]{2})?$ : the brand on any country domain
fn any_country(h: &str, names: &[&str]) -> bool {
    let p: Vec<&str> = h.split('.').collect();
    let az = |s: &str, lo, hi| (lo..=hi).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_lowercase());
    let n = p.len();
    (n >= 2 && names.contains(&p[n - 2]) && az(p[n - 1], 2, 3)) || (n >= 3 && names.contains(&p[n - 3]) && az(p[n - 2], 2, 3) && az(p[n - 1], 2, 2))
}
/// m is `head`, an optional separator of `seps`, then one of `tails`
fn joined(m: &str, head: &str, seps: &str, tails: &[&str]) -> bool {
    let Some(r) = m.strip_prefix(head) else { return false };
    tails.contains(&r) || r.chars().next().is_some_and(|c| seps.contains(c) && tails.contains(&&r[c.len_utf8()..]))
}

/// the channel of a hit with this utm_medium
pub fn of_medium(medium: &str) -> &'static str {
    let m = &lower(trim(medium))[..];
    let s = "-_ ";
    if ["cpc", "ppc", "cpm", "cpv", "cpa", "cpp", "paid", "display", "banner", "retargeting", "remarketing", "ad", "ads", "sponsored", "affiliate"].contains(&m)
        || joined(m, "paid", s, &["search", "social", "media", "ad", "ads"])
    {
        "Paid"
    } else if ["email", "mail", "newsletter", "mailing"].contains(&m) || joined(m, "e", "-_", &["mail"]) {
        "Email"
    } else if m == "social" || m == "sm" || joined(m, "social", s, &["", "media", "network", "post"]) || joined(m, "organic", s, &["social"]) {
        "Social"
    } else if ["organic", "search", "seo"].contains(&m) || joined(m, "organic", s, &["search"]) {
        "Search"
    } else if ["ai", "llm", "chatbot"].contains(&m) || joined(m, "ai", s, &["assistant"]) {
        "AI assistants"
    } else {
        "Referral"
    }
}

/// the channel of a hit without utm_medium, by its referrer host ("" = Direct)
pub fn of_host(host: &str) -> &'static str {
    let h = &lower(host)[..];
    if h.is_empty() {
        "Direct"
    } else if in_list(h, AI) {
        "AI assistants"
    } else if in_list(h, EMAIL) || h.starts_with("mail.") || h.starts_with("webmail.") {
        "Email"
    } else if in_list(h, SEARCH) || any_country(h, &["google", "yandex", "yahoo"]) {
        "Search"
    } else if in_list(h, SOCIAL) || any_country(h, &["pinterest"]) {
        "Social"
    } else {
        "Referral"
    }
}
