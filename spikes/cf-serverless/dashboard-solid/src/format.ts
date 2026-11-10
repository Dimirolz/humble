import type { Dim, Period, Totals } from "./data/contract.ts";
import { COUNTRIES } from "./countries.ts";

export type Metric = "visitors" | "pageviews" | "bounce_rate" | "visit_duration";
export const METRICS: { id: Metric; label: string; short: string }[] = [
  { id: "visitors", label: "Visitors", short: "Visitors" },
  { id: "pageviews", label: "Pageviews", short: "Views" },
  { id: "bounce_rate", label: "Bounce rate", short: "Bounce" },
  { id: "visit_duration", label: "Visit duration", short: "Duration" },
];

/** The metric value of a Totals-shaped record (bounce rate in %, duration in seconds). */
export function value(t: Totals, m: Metric): number {
  if (m === "bounce_rate") return t.sessions ? (100 * t.bounces) / t.sessions : 0;
  if (m === "visit_duration") return t.sessions ? t.duration_us / t.sessions / 1e6 : 0;
  return t[m];
}

// No Intl constructors at module load: DisplayNames ~115 ms and DateTimeFormat ~42 ms at 4x CPU on a cold start.
const group = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export function fmtN(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  if (n >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "k";
  return group(Math.round(n));
}
export const fmtFull = (n: number) => group(Math.round(n));
export function fmtDur(s: number): string {
  s = Math.round(s);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
/** Axis label: like fmt, without a trailing ".0" ("50k", not "50.0k"). */
export const fmtTick = (m: Metric, v: number) => fmt(m, v).replace(/\.0(?=[kM]$)/, "");
export function fmt(m: Metric, v: number, full = false): string {
  if (m === "bounce_rate") return Math.round(v) + "%";
  if (m === "visit_duration") return fmtDur(v);
  return full ? fmtFull(v) : fmtN(v);
}

/** Change vs the previous period for the small strip: an arrow and a relative %. No colour and no "new" badge:
 *  with nothing to compare against it stays empty, and the answer line says so once. */
export function delta(cur: number, prev: number): { text: string; spoken: string } {
  if (!prev) return { text: "", spoken: "nothing to compare with" };
  const p = Math.round((100 * (cur - prev)) / prev);
  if (p === 0) return { text: "0%", spoken: "no change" };
  return { text: `${p > 0 ? "↑" : "↓"} ${Math.abs(p)}%`, spoken: `${p > 0 ? "up" : "down"} ${Math.abs(p)}%` };
}

const WORDS: Record<Metric, [string, string]> = { visitors: ["more", "fewer"], pageviews: ["more", "fewer"], bounce_rate: ["higher", "lower"], visit_duration: ["longer", "shorter"] };
/** The comparison in plain words, one line: "15% fewer than the previous 7 days (122,215)". */
export function compare(m: Metric, cur: Totals, prev: Totals, prevName: string): string {
  if (!prev.pageviews) return `No visits in ${prevName}${cur.pageviews ? "" : " either"}`;
  const c = value(cur, m), q = value(prev, m), was = ` (${fmt(m, q, true)})`;
  const p = q ? Math.round((100 * (c - q)) / q) : 0;
  if (!q && c) return `None in ${prevName}`;
  return p ? `${Math.abs(p)}% ${WORDS[m][p > 0 ? 0 : 1]} than ${prevName}${was}` : `Same as ${prevName}${was}`;
}
/** The word after the big number: "visitors", "pageview", "bounce rate", "per visit". */
export function unit(m: Metric, v: number): string {
  return m === "bounce_rate" ? "bounce rate" : m === "visit_duration" ? "per visit" : (m === "visitors" ? "visitor" : "pageview") + (Math.round(v) === 1 ? "" : "s");
}

export const PERIODS: { id: Period; label: string; cur: string; prev: string }[] = [
  { id: "today", label: "Today", cur: "Today", prev: "yesterday" },
  { id: "7d", label: "7 days", cur: "Last 7 days", prev: "the previous 7 days" },
  { id: "30d", label: "30 days", cur: "Last 30 days", prev: "the previous 30 days" },
];

let names: Map<string, string> | undefined;
const country = (cc: string) => (names ??= new Map(COUNTRIES.split("|").map((x) => [x.slice(0, 2), x.slice(2)]))).get(cc) ?? cc;
/** Display label for a list key. Keys stay raw in filters and data attributes. */
export function label(dim: Dim, key: string): string {
  if (!key) return dim === "ref_host" ? "Direct / none" : dim === "utm_source" ? "(none)" : "Unknown";
  // country names from the browser (no data download); no flag emoji: Windows and headless Chrome show letter boxes
  if (dim === "country") return country(key);
  return key;
}

const WD = "Sun Mon Tue Wed Thu Fri Sat".split(" "), MO = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** Bucket label: "Mon 3 Nov" for days, "14:00" for hours. */
export function bucketLabel(t: string, hourly: boolean, short = false): string {
  if (hourly) return t.slice(11, 16);
  const d = new Date(t.slice(0, 10) + "T00:00:00Z"), dm = `${d.getUTCDate()} ${MO[d.getUTCMonth()]}`;
  return short ? dm : `${WD[d.getUTCDay()]} ${dm}`;
}
