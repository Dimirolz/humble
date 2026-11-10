import type { Dim, Period, Totals } from "./data/contract.ts";
import { COUNTRIES } from "./countries.ts";

export type Metric = "visitors" | "pageviews" | "bounce_rate" | "visit_duration";
export const METRICS: { id: Metric; label: string; lowerIsBetter?: boolean }[] = [
  { id: "visitors", label: "Visitors" },
  { id: "pageviews", label: "Pageviews" },
  { id: "bounce_rate", label: "Bounce rate", lowerIsBetter: true },
  { id: "visit_duration", label: "Visit duration" },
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

export interface Delta { text: string; tone: "good" | "bad" | "flat"; spoken: string }
/** Change vs the previous period. Relative % for every metric; "new" when the previous value is 0. */
export function delta(cur: number, prev: number, lowerIsBetter = false): Delta {
  if (!prev) return cur ? { text: "new", tone: "flat", spoken: "no data in the previous period" } : { text: "–", tone: "flat", spoken: "no change" };
  const p = Math.round((100 * (cur - prev)) / prev);
  if (p === 0) return { text: "0%", tone: "flat", spoken: "no change" };
  const up = p > 0;
  return { text: `${up ? "↑" : "↓"} ${Math.abs(p)}%`, tone: up !== lowerIsBetter ? "good" : "bad", spoken: `${up ? "up" : "down"} ${Math.abs(p)}%` };
}

export const PERIODS: { id: Period; label: string; prev: string }[] = [
  { id: "today", label: "Today", prev: "yesterday" },
  { id: "7d", label: "7 days", prev: "previous 7 days" },
  { id: "30d", label: "30 days", prev: "previous 30 days" },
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
