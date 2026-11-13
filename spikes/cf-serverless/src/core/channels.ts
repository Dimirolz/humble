// Channels: the one mapping table from a hit's referrer host and utm_medium to a channel. The API
// (src/core/v1.ts, in the DO) builds the `channel` list from it; the dashboard only shows names. Any other adapter
// (browser compute, the Rust self-host) must use this same table.
//
// Rules, per hit:
//   1. a non-empty utm_medium decides: MEDIUM below, else Referral (somebody tagged a link);
//   2. otherwise the referrer host (lower case, "www." / "m." dropped): AI assistants, Email, Search, Social by the
//      lists below (exact host or a subdomain of it; Google/Yandex/... on any country domain), else Referral;
//   3. no utm_medium and no referrer host: Direct.
// How the list is counted (the known over-count): the core counts visitors per list row, per day, and one reader can
// have hits in several rows (two referrers in a day). Channels add those rows up, so a reader who came from Google
// and later from Reddit on the same day counts in Search and in Social, and channels can add up to more than
// the visitors total. Direct cannot be read from rows (every page after the first has no referrer either), so
// Direct = visitors − the other channels (at least 0): it shrinks by the same over-count.
export const CHANNELS = ["Direct", "Search", "Social", "Email", "AI assistants", "Referral", "Paid"] as const;
export type Channel = (typeof CHANNELS)[number];

const MEDIUM: [RegExp, Channel][] = [
  [/^(cpc|ppc|cpm|cpv|cpa|cpp|paid|paid[-_ ]?(search|social|media|ads?)|display|banner|retargeting|remarketing|ads?|sponsored|affiliate)$/, "Paid"],
  [/^(e[-_]?mail|mail|newsletter|mailing)$/, "Email"],
  [/^(social|social[-_ ]?(media|network|post)?|sm|organic[-_ ]?social)$/, "Social"],
  [/^(organic|search|organic[-_ ]?search|seo)$/, "Search"],
  [/^(ai|llm|chatbot|ai[-_ ]?assistant)$/, "AI assistants"],
];

const AI = ["chatgpt.com", "chat.openai.com", "openai.com", "perplexity.ai", "claude.ai", "gemini.google.com", "bard.google.com",
  "copilot.microsoft.com", "copilot.cloud.microsoft", "you.com", "phind.com", "poe.com", "chat.deepseek.com", "deepseek.com",
  "meta.ai", "grok.com", "chat.mistral.ai", "chat.qwen.ai", "kimi.com", "kimi.moonshot.cn", "duck.ai"];
const EMAIL = ["mail.google.com", "inbox.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com", "mail.yahoo.com",
  "mail.proton.me", "mail.yandex.ru", "e.mail.ru", "mail.aol.com", "mail.zoho.com", "app.fastmail.com", "mail.tutanota.com", "app.tuta.com",
  "mail.ru", "mail.163.com", "mail.qq.com", "gmx.net", "web.de"];
const SEARCH = ["bing.com", "duckduckgo.com", "search.yahoo.com", "yahoo.com", "baidu.com", "ecosia.org", "search.brave.com", "kagi.com",
  "startpage.com", "qwant.com", "naver.com", "seznam.cz", "sogou.com", "so.com", "ask.com", "search.aol.com", "yep.com", "mojeek.com",
  "presearch.com", "search.naver.com", "daum.net", "petalsearch.com", "metager.org", "swisscows.com", "lite.duckduckgo.com"];
const SEARCH_RE = /(^|\.)(google|yandex|yahoo)\.[a-z]{2,3}(\.[a-z]{2})?$/;
const SOCIAL = ["facebook.com", "fb.com", "instagram.com", "t.co", "twitter.com", "x.com", "linkedin.com", "lnkd.in", "reddit.com",
  "news.ycombinator.com", "pinterest.com", "youtube.com", "youtu.be", "tiktok.com", "threads.net", "threads.com", "bsky.app", "mastodon.social",
  "mastodon.online", "fosstodon.org", "hachyderm.io", "vk.com", "ok.ru", "t.me", "telegram.org", "wa.me", "whatsapp.com", "discord.com",
  "quora.com", "lobste.rs", "tumblr.com", "snapchat.com", "tildes.net", "lemmy.world", "weibo.com", "xing.com", "habr.com", "dev.to", "producthunt.com"];
const PIN_RE = /(^|\.)pinterest\.[a-z]{2,3}(\.[a-z]{2})?$/;

const norm = (h: string) => h.toLowerCase().replace(/^(www|m|l|lm|old|out|mobile)\./, "");
const inList = (h: string, list: string[]) => list.some((d) => h === d || h.endsWith("." + d));

/** the channel of a hit with this utm_medium ("" = none) */
export function channelOfMedium(medium: string): Channel {
  const m = medium.trim().toLowerCase();
  for (const [re, c] of MEDIUM) if (re.test(m)) return c;
  return "Referral";
}

/** the channel of a hit without utm_medium, by its referrer host ("" = Direct) */
export function channelOfHost(host: string): Channel {
  if (!host) return "Direct";
  const h = norm(host);
  if (inList(h, AI)) return "AI assistants";
  if (inList(h, EMAIL) || /^(web)?mail\./.test(h)) return "Email";
  if (inList(h, SEARCH) || SEARCH_RE.test(h)) return "Search";
  if (inList(h, SOCIAL) || PIN_RE.test(h)) return "Social";
  return "Referral";
}

export interface ChRow { key: string; visitors: number; pageviews: number; events: number }
/** a part of a channel: a referrer host (hits without utm_medium) or a utm_medium value */
export interface ChPart extends ChRow { dim: "ref_host" | "utm_medium" }

/**
 * The channel list from the full referrer list of hits without utm_medium (`hosts`) and the full utm_medium list
 * (`mediums`; its "" row is ignored), with the totals for Direct. Sorted by visitors, then name; empty channels dropped.
 */
export function channelRows(totals: { visitors: number; pageviews: number; events: number }, hosts: ChRow[], mediums: ChRow[]): { rows: ChRow[]; parts: Map<Channel, ChPart[]> } {
  const sum = new Map<Channel, ChRow>();
  const parts = new Map<Channel, ChPart[]>();
  const add = (c: Channel, r: ChRow, dim: ChPart["dim"]) => {
    const s = sum.get(c) ?? { key: c, visitors: 0, pageviews: 0, events: 0 };
    s.visitors += r.visitors; s.pageviews += r.pageviews; s.events += r.events;
    sum.set(c, s);
    (parts.get(c) ?? parts.set(c, []).get(c)!).push({ dim, key: r.key, visitors: r.visitors, pageviews: r.pageviews, events: r.events });
  };
  for (const r of mediums) if (r.key !== "") add(channelOfMedium(r.key), r, "utm_medium");
  for (const r of hosts) if (r.key !== "") add(channelOfHost(r.key), r, "ref_host");
  let v = 0, pv = 0, ev = 0;
  for (const s of sum.values()) { v += s.visitors; pv += s.pageviews; ev += s.events; }
  const direct = { key: "Direct", visitors: Math.max(0, totals.visitors - v), pageviews: Math.max(0, totals.pageviews - pv), events: Math.max(0, totals.events - ev) };
  if (direct.visitors || direct.pageviews || direct.events) sum.set("Direct", direct);
  const byV = (a: ChRow, b: ChRow) => b.visitors - a.visitors || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const ps of parts.values()) ps.sort(byV);
  return { rows: [...sum.values()].sort(byV), parts };
}
