// The traffic classes (src/core/traffic.ts): which class and name each kind of visitor gets.
//   node scripts/traffic-test.ts   (exit 1 on a failure; prints a JSON summary)
import { classifyAgent, nameOf, namedReason, signerOf, labelOf } from "../src/core/traffic.ts";

const CH = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const js = (x: object = {}) => JSON.stringify({ d: "a.test", u: "https://a.test/", s: "desktop", ...x });
const nojs = JSON.stringify({ d: "a.test", u: "https://a.test/" });
type Case = [string, string, string, string | null | undefined, string | null]; // label, ua, body, signature, expected agent (null: not an agent)
const cases: Case[] = [
  ["chrome", CH, js(), null, null],
  ["firefox", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0", js(), null, null],
  ["safari iphone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", js(), null, null],
  ["edge", CH + " Edg/142.0.0.0", js(), null, null],
  ["webdriver flag", CH, js({ w: 1 }), null, "webdriver"],
  ["rewritten UA flag", CH, js({ w: 2 }), null, "ua-rewritten"],
  ["both flags", CH, js({ w: 3 }), null, "webdriver"],
  ["headless chrome UA", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0.0.0 Safari/537.36", js({ w: 1 }), null, "headlesschrome"],
  ["chatgpt agent signed", CH, js(), '"https://chatgpt.com"', "chatgpt"],
  ["unknown signer", CH, js(), '"https://agents.example.org"', "signed-agent"],
  ["claude desktop", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/1.2.3 Chrome/142.0.0.0 Electron/38.0.0 Safari/537.36", js(), null, "claude-desktop"],
  ["devin", CH + " Devin/1.0", js(), null, "devin"],
  ["nova act", CH + " Agent-NovaAct/0.9", js(), null, "agent-novaact"],
  ["google agent", "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/)", js(), null, "google-agent"],
  ["playwright UA", CH + " Playwright/1.50", js(), null, "playwright"],
  ["specific beats generic", "Mozilla/5.0 HeadlessChrome/150.0 Devin/1.0", js(), null, "devin"],
  ["ChatGPT-User with JS", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", js(), null, "chatgpt-user"],
  ["ChatGPT-User without JS", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", nojs, null, null],
  ["webdriver without JS signal", CH, JSON.stringify({ d: "a.test", u: "https://a.test/", w: 1 }), null, null],
  ["curl with s (HTTP client)", "curl/8.5.0", js(), null, null],
  ["python with s", "python-requests/2.32", js(), null, null],
  ["googlebot rendering", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", js(), null, null],
  ["bad json", CH, "{", null, null],
  ["w as string", CH, js({ w: "1" }), null, null],
  // match precision (agents-mutants): a token needs a separator before it, a versioned name a "/", a word no letter before it
  ["token inside a word", CH + " SuperNovaAct/2.0", js(), null, null],
  ["versioned name without a version", "Mozilla/5.0 (X11; Linux x86_64; Antigravity Edition) AppleWebKit/537.36 Chrome/142.0.0.0", js(), null, null],
  ["word inside a word", CH + " XClaude-User", js(), null, null],
  ["signature without a URL", CH, js(), 'sig1=("@authority")', "signed-agent"],
];
let fail = 0;
const out: Record<string, string | null> = {};
for (const [label, ua, body, sig, want] of cases) {
  const got = classifyAgent({ ua, body, signature: sig ?? null })?.name ?? null;
  out[label] = got;
  if (got !== want) { fail++; console.error(`FAIL ${label}: want ${want}, got ${got}`); }
}
// named drop reasons
const reasons: [string, string, string][] = [
  ["ua", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", "ua/gptbot"],
  ["ua", "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)", "ua/claudebot"],
  ["ua", "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)", "ua/bytespider"],
  ["ua", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "ua/googlebot"],
  ["ua", "curl/8.5.0", "ua/curl"],
  ["nojs", CH, "nojs"],
];
for (const [r, ua, want] of reasons) {
  const got = namedReason(r, ua);
  out["reason " + want] = got;
  if (got !== want) { fail++; console.error(`FAIL reason: want ${want}, got ${got}`); }
}
if (signerOf('"https://chatgpt.com"') !== "chatgpt" || signerOf(null) !== null) { fail++; console.error("FAIL signer"); }
if (labelOf("chatgpt") !== "ChatGPT" || labelOf("webdriver") !== "Automated browser (WebDriver)") { fail++; console.error("FAIL label", labelOf("chatgpt")); }
// cost: one classification of a normal Chrome hit
const t0 = performance.now();
for (let i = 0; i < 2000; i++) classifyAgent({ ua: CH + " " + i, body: js(), signature: null });
const us = ((performance.now() - t0) / 2000) * 1000;
console.log(JSON.stringify({ pass: !fail, fail, cases: cases.length + reasons.length + 2, classify_us_per_hit: Math.round(us), out }));
process.exit(fail ? 1 : 0);
