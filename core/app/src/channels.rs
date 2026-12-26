//! Port of src/core/channels.ts: a hit's referrer host and utm_medium -> a channel. The rules and the known
//! over-count are explained there.
use crate::js::{self, cmp16};
use crate::v1::{Row, M};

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
    let m = &js::trim(medium).to_lowercase()[..];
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
    let h = &host.to_lowercase()[..];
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

/// The channel list, and each channel's parts (referrer hosts and mediums), by visitors, then name.
pub fn rows(totals: &M, hosts: &[Row], mediums: &[Row]) -> (Vec<Row>, Vec<(&'static str, Vec<Row>)>) {
    let mut sum: Vec<Row> = Vec::new();
    let mut parts: Vec<(&'static str, Vec<Row>)> = Vec::new();
    let mut all = M::default();
    let tagged = mediums.iter().map(|r| (of_medium(&r.key), r, "utm_medium")).chain(hosts.iter().map(|r| (of_host(&r.key), r, "ref_host")));
    for (c, r, dim) in tagged.filter(|x| !x.1.key.is_empty()) {
        let i = parts.iter().position(|p| p.0 == c).unwrap_or_else(|| {
            parts.push((c, Vec::new()));
            sum.push(Row { key: c.into(), ..Row::default() });
            parts.len() - 1
        });
        sum[i].m.add3(&r.m);
        all.add3(&r.m);
        parts[i].1.push(Row { dim: Some(dim), ..r.clone() });
    }
    let direct = M { visitors: (totals.visitors - all.visitors).max(0), pageviews: (totals.pageviews - all.pageviews).max(0), events: (totals.events - all.events).max(0), ..M::default() };
    if direct != M::default() {
        sum.push(Row { key: "Direct".into(), m: direct, ..Row::default() });
    }
    let by = |a: &Row, b: &Row| b.m.visitors.cmp(&a.m.visitors).then_with(|| cmp16(&a.key, &b.key));
    sum.sort_by(by);
    parts.iter_mut().for_each(|p| p.1.sort_by(by));
    (sum, parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hosts_and_mediums() {
        for (h, c) in [("", "Direct"), ("www.google.co.uk", "Search"), ("google.com", "Search"), ("notgoogle.com", "Referral"), ("mail.google.com", "Email"), ("gemini.google.com", "AI assistants"),
            ("old.reddit.com", "Social"), ("pinterest.co.uk", "Social"), ("webmail.x.org", "Email"), ("yandex.com.tr", "Search"), ("google.info", "Referral"), ("max.com", "Referral")] {
            assert_eq!(of_host(h), c, "{h}");
        }
        for (m, c) in [("CPC", "Paid"), ("paid-social", "Paid"), ("paidads", "Paid"), ("e-mail", "Email"), ("social-", "Social"), ("social_media", "Social"), ("organic", "Search"), ("organicsocial", "Social"), ("ai assistant", "AI assistants"), ("rss", "Referral")] {
            assert_eq!(of_medium(m), c, "{m}");
        }
    }
}
