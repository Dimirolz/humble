// Three traffic classes: bots, AI agents, humans. The ingest
// asks `classify` before the core sees the hit, so an agent never reaches the event log (human numbers never
// include agents).
//
// The rules, in order:
//   1. no JS signal (no screen class `s`, which only the tracker sends): not an agent. The core's rules decide
//      (a bot: `ua` or `nojs`), and a listed name rides on the drop counter (ua/gptbot, nojs/chatgpt-user).
//   2. a named agent: the User-Agent matches a listed AI product or automated browser (AgentCake's lists,
//      src/core/agentlist.ts); a specific name beats a generic tool (Headless Chrome, Playwright).
//   3. a Web Bot Auth signer: a `Signature-Agent` header names a listed agent operator (chatgpt.com, ...). Not
//      verified (a forged one only makes a hit count as an agent, never as a human).
//   4. the tracker's automation signals (`w`, a bit set): 1 = navigator.webdriver (WebDriver, CDP-launched or
//      headless Chrome), 2 = the User-Agent was rewritten (Chromium's userAgentData brands are empty or name
//      another Chromium version than navigator.userAgent: an override by CDP or by --user-agent).
//   5. otherwise the core's bot rules (UA needles, ASN) and then a human.
// Names are only ever list ids or the fixed signal ids below, so the side tables have a bounded set of names.
import { NAMES, SIGNERS, LABELS, TOKEN_BEFORE, TOKEN_AFTER } from "./agentlist.ts";

export type TrafficClass = "agent" | "bot" | "human";
/** how an agent was recognised */
export type Via = "ua" | "signature" | "webdriver" | "ua-rewritten";
export interface AgentHit { name: string; via: Via }

/** the signal ids (the agent's name when nothing more specific is known) */
export const SIGNAL_NAMES: Record<string, string> = { webdriver: "Automated browser (WebDriver)", "ua-rewritten": "Browser with a rewritten User-Agent", "signed-agent": "Signed agent (unknown signer)" };
export const W_WEBDRIVER = 1, W_UA_REWRITTEN = 2;
/** screen classes the tracker sends (the core's NoJs rule) */
const SCREENS = new Set(["mobile", "tablet", "desktop", "laptop"]);

interface Pat { m: string; t: string; re?: RegExp }
interface Entry { id: string; name: string; c: string; pats: Pat[] }
let table: Entry[] | null = null;
/** a quick test first: one alternation of every literal pattern (~4 µs for a browser UA, against ~70 µs for the scan) */
let any: RegExp | null = null, regexes: RegExp[] = [];
function entries(): Entry[] {
  if (table) return table;
  table = NAMES.map(([id, name, c, p]) => ({ id, name: name || id, c, pats: p.split("\u0001").map((s) => ({ m: s[0], t: s.slice(1), ...(s[0] === "r" ? { re: new RegExp(s.slice(1)) } : {}) })) }));
  const lits = new Set<string>();
  for (const e of table) for (const p of e.pats) if (p.re) regexes.push(p.re); else lits.add(p.t);
  any = new RegExp([...lits].sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|"));
  return table;
}
const alnum = (ch: string) => /[A-Za-z0-9]/.test(ch);
/** where pattern p matches ua: [start, end) or null (agentcake/detect/lists.py _Pattern.find) */
export function find(p: Pat, ua: string): [number, number] | null {
  if (p.m === "e") return ua === p.t ? [0, ua.length] : null;
  if (p.m === "p") return ua.startsWith(p.t) ? [0, p.t.length] : null;
  if (p.m === "r") {
    const m = p.re!.exec(ua);
    return m ? [m.index, m.index + m[0].length] : null;
  }
  for (let at = ua.indexOf(p.t); at !== -1; at = ua.indexOf(p.t, at + 1)) {
    const end = at + p.t.length, prev = at ? ua[at - 1] : "", next = end < ua.length ? ua[end] : "";
    if (p.m === "w" ? !prev || !alnum(prev) : (!prev || TOKEN_BEFORE.includes(prev)) && (p.m === "v" ? next === "/" : !next || TOKEN_AFTER.includes(next))) return [at, end];
  }
  return null;
}
export interface UaName { id: string; name: string; c: string }
/** The listed name a User-Agent declares: a match inside a longer one gives way to it (Googlebot-Image over
 *  Googlebot); a generic tool (class G or H) gives way to a named product; then the longest match wins. */
export function nameOf(ua: string): UaName | null {
  if (!ua) return null;
  const es = entries();
  if (!any!.test(ua) && !regexes.some((r) => r.test(ua))) return null;
  const hits: { e: Entry; s: [number, number] }[] = [];
  for (const e of es) {
    let best: [number, number] | null = null;
    for (const p of e.pats) {
      const s = find(p, ua);
      if (s && (!best || s[1] - s[0] > best[1] - best[0])) best = s;
    }
    if (best) hits.push({ e, s: best });
  }
  if (!hits.length) return null;
  const inside = (a: [number, number], b: [number, number]) => a !== b && b[0] <= a[0] && a[1] <= b[1] && b[1] - b[0] > a[1] - a[0];
  let hs = hits.filter((h) => !hits.some((o) => inside(h.s, o.s)));
  const specific = hs.filter((h) => h.e.c !== "G" && h.e.c !== "H");
  if (specific.length) hs = specific;
  hs.sort((a, b) => b.s[1] - b.s[0] - (a.s[1] - a.s[0]) || (a.e.id < b.e.id ? -1 : 1));
  const e = hs[0].e;
  return { id: e.id, name: e.name, c: e.c };
}

/** the display name of an agent or bot id */
export function labelOf(id: string): string {
  if (Object.hasOwn(SIGNAL_NAMES, id)) return SIGNAL_NAMES[id];
  if (Object.hasOwn(LABELS, id)) return LABELS[id];
  return entries().find((e) => e.id === id)?.name ?? id;
}

/** the agent operator a Signature-Agent header names (RFC 9421 / Web Bot Auth: a quoted https URL), or null */
export function signerOf(h: string | null): string | null {
  if (!h) return null;
  const m = /https:\/\/([a-z0-9.-]+)/i.exec(h);
  if (!m) return "signed-agent";
  const host = m[1].toLowerCase();
  return Object.hasOwn(SIGNERS, host) ? SIGNERS[host] : "signed-agent";
}

export interface Seen {
  ua: string;
  /** the tracker's body (JSON text); parsed here only for `s` and `w` */
  body: string;
  /** the Signature-Agent request header */
  signature?: string | null;
}

/** null: not an agent (bot rules, then a human). Cheap: one JSON.parse and one pass over the name list. */
export function classifyAgent(x: Seen): AgentHit | null {
  let b: any;
  try {
    b = JSON.parse(x.body);
  } catch {
    return null; // the core answers BadPayload
  }
  if (!b || typeof b !== "object" || !SCREENS.has(b.s)) return null; // no JS: a bot by the core's rules
  const n = nameOf(x.ua);
  if (n && n.c === "A") return { name: n.id, via: "ua" };
  const signer = signerOf(x.signature ?? null);
  if (signer) return { name: signer, via: "signature" };
  if (n && n.c === "G") return { name: n.id, via: "ua" };
  const w = typeof b.w === "number" ? b.w : 0;
  if (w & W_WEBDRIVER) return { name: "webdriver", via: "webdriver" };
  if (w & W_UA_REWRITTEN) return { name: "ua-rewritten", via: "ua-rewritten" };
  return null;
}

/** the drop reason with the bot's listed name when it has one: "ua/gptbot"; plain "ua" otherwise */
export function namedReason(reason: string, ua: string): string {
  const n = nameOf(ua);
  return n ? reason + "/" + n.id : reason;
}
