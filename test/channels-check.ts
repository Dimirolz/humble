// Fixed cases for the channel table (src/core/channels.ts). The v1 differential cannot see a wrong table entry:
// the reference (scripts/v1-ref.mjs) uses the same table. Run by `do-diff --v1` (so by the mutants) and alone:
//   node scripts/channels-check.ts
import { channelOfHost, channelOfMedium, channelRows } from "../src/core/channels.ts";

const HOSTS: [string, string][] = [
  ["", "Direct"], ["www.google.com", "Search"], ["google.co.uk", "Search"], ["yandex.ru", "Search"], ["duckduckgo.com", "Search"],
  ["bing.com", "Search"], ["search.brave.com", "Search"], ["gemini.google.com", "AI assistants"], ["chatgpt.com", "AI assistants"],
  ["www.perplexity.ai", "AI assistants"], ["claude.ai", "AI assistants"], ["copilot.microsoft.com", "AI assistants"],
  ["mail.google.com", "Email"], ["outlook.live.com", "Email"], ["webmail.example.org", "Email"], ["t.co", "Social"],
  ["m.facebook.com", "Social"], ["l.facebook.com", "Social"], ["old.reddit.com", "Social"], ["news.ycombinator.com", "Social"],
  ["www.linkedin.com", "Social"], ["pinterest.de", "Social"], ["mastodon.social", "Social"], ["github.com", "Referral"],
  ["blog.example.com", "Referral"], ["WWW.GOOGLE.DE", "Search"], ["notgoogle.com", "Referral"],
];
const MEDIUMS: [string, string][] = [
  ["cpc", "Paid"], ["paid_social", "Paid"], ["display", "Paid"], ["email", "Email"], ["Newsletter", "Email"], ["social", "Social"],
  ["organic", "Search"], ["ai", "AI assistants"], ["referral", "Referral"], ["podcast", "Referral"],
];

export function channelsCheck(): string[] {
  const bad: string[] = [];
  for (const [h, want] of HOSTS) if (channelOfHost(h) !== want) bad.push(`host ${JSON.stringify(h)}: ${channelOfHost(h)}, want ${want}`);
  for (const [m, want] of MEDIUMS) if (channelOfMedium(m) !== want) bad.push(`medium ${m}: ${channelOfMedium(m)}, want ${want}`);
  const r = (key: string, visitors: number) => ({ key, visitors, pageviews: visitors * 2, events: 0 });
  const { rows, parts } = channelRows({ visitors: 10, pageviews: 30, events: 0 }, [r("google.com", 4), r("t.co", 4), r("", 9)], [r("cpc", 4), r("", 7)]);
  const got = rows.map((x) => `${x.key}:${x.visitors}/${x.pageviews}`).join(" ");
  // Direct = 10 - 12 -> 0 visitors, 30 - 24 = 6 pageviews; ties by name
  if (got !== "Paid:4/8 Search:4/8 Social:4/8 Direct:0/6") bad.push(`rows: ${got}`);
  if (parts.get("Paid")?.[0]?.dim !== "utm_medium" || parts.get("Search")?.[0]?.key !== "google.com") bad.push("parts");
  return bad;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bad = channelsCheck();
  console.log(JSON.stringify({ cases: HOSTS.length + MEDIUMS.length + 2, bad }));
  process.exit(bad.length ? 1 : 0);
}
