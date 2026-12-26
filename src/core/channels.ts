// The channel list. Which channel a referrer host or a utm_medium belongs to is decided in core/rules/src/channels.rs; here
// it is only asked, for a whole list at once.
//
// How the list is counted (the known over-count): the core counts visitors per list row, per day, and one reader can
// have hits in several rows (two referrers in a day). Channels add those rows up, so a reader who came from Google
// and later from Reddit on the same day counts in Search and in Social, and channels can add up to more than
// the visitors total. Direct cannot be read from rows (every page after the first has no referrer either), so
// Direct = visitors − the other channels (at least 0): it shrinks by the same over-count.
import type { Channel } from "./names.ts";
import { OP, type Core } from "./wasm.ts";

/** the channels of hits without utm_medium by their referrer hosts, and of hits with these utm_mediums */
export type AskChannels = (hosts: string[], mediums: string[]) => { hosts: Channel[]; mediums: Channel[] };
export const askChannels = (core: Core): AskChannels => (hosts, mediums) =>
  hosts.length || mediums.length ? core.call(OP.channels, { hosts, mediums }).json : { hosts: [], mediums: [] };

export interface ChRow { key: string; visitors: number; pageviews: number; events: number }
/** a part of a channel: a referrer host (hits without utm_medium) or a utm_medium value */
export interface ChPart extends ChRow { dim: "ref_host" | "utm_medium" }

/**
 * The channel list from the full referrer list of hits without utm_medium (`hosts`) and the full utm_medium list
 * (`mediums`; its "" row is ignored), with the totals for Direct. Sorted by visitors, then name; empty channels dropped.
 */
export function channelRows(ask: AskChannels, totals: { visitors: number; pageviews: number; events: number }, hosts: ChRow[], mediums: ChRow[]): { rows: ChRow[]; parts: Map<Channel, ChPart[]> } {
  const sum = new Map<Channel, ChRow>();
  const parts = new Map<Channel, ChPart[]>();
  const add = (c: Channel, r: ChRow, dim: ChPart["dim"]) => {
    const s = sum.get(c) ?? { key: c, visitors: 0, pageviews: 0, events: 0 };
    s.visitors += r.visitors; s.pageviews += r.pageviews; s.events += r.events;
    sum.set(c, s);
    (parts.get(c) ?? parts.set(c, []).get(c)!).push({ dim, key: r.key, visitors: r.visitors, pageviews: r.pageviews, events: r.events });
  };
  const hs = hosts.filter((r) => r.key !== ""), ms = mediums.filter((r) => r.key !== "");
  const of = ask(hs.map((r) => r.key), ms.map((r) => r.key));
  ms.forEach((r, i) => add(of.mediums[i], r, "utm_medium"));
  hs.forEach((r, i) => add(of.hosts[i], r, "ref_host"));
  let v = 0, pv = 0, ev = 0;
  for (const s of sum.values()) { v += s.visitors; pv += s.pageviews; ev += s.events; }
  const direct = { key: "Direct", visitors: Math.max(0, totals.visitors - v), pageviews: Math.max(0, totals.pageviews - pv), events: Math.max(0, totals.events - ev) };
  if (direct.visitors || direct.pageviews || direct.events) sum.set("Direct", direct);
  const byV = (a: ChRow, b: ChRow) => b.visitors - a.visitors || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const ps of parts.values()) ps.sort(byV);
  return { rows: [...sum.values()].sort(byV), parts };
}
