// Time zone offset spans from Intl (Workers and browsers both have full ICU), so the Zig core needs
// no tz rules: the host hands it [{end, off}] covering [from, to).
const fmts = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset", year: "numeric" });
    fmts.set(tz, f);
  }
  return f;
}

/** UTC offset of tz at a UTC instant, in milliseconds. */
export function offsetMs(tz: string, ms: number): number {
  const part = fmt(tz).formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?(?::?(\d{2}))?/.exec(part);
  if (!m) return 0;
  const s = (+m[2] * 3600 + +(m[3] ?? 0) * 60 + +(m[4] ?? 0)) * 1000;
  return m[1] === "-" ? -s : s;
}

export interface Span {
  end: number;
  off: number;
} // microseconds

export function validTz(tz: string): boolean {
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

/** Spans of constant offset over [fromUs, toUs). Transitions are found by bisection to the second. */
export function tzSpans(tz: string | undefined, fromUs: number, toUs: number): Span[] {
  if (!tz || tz === "UTC" || tz === "Etc/UTC") return [{ end: toUs, off: 0 }];
  const out: Span[] = [];
  const step = 6 * 3600_000;
  let t = Math.floor(fromUs / 1e6) * 1000;
  const end = Math.ceil(toUs / 1000);
  let off = offsetMs(tz, t);
  while (t < end) {
    let u = Math.min(t + step, end);
    const o2 = offsetMs(tz, u);
    if (o2 !== off) {
      let lo = t, hi = u; // off at lo, o2 at hi
      while (hi - lo > 1000) {
        const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
        if (offsetMs(tz, mid) === off) lo = mid;
        else hi = mid;
      }
      hi = Math.ceil(hi / 1000) * 1000;
      out.push({ end: hi * 1000, off: off * 1000 });
      off = offsetMs(tz, hi);
      t = hi;
      continue;
    }
    t = u;
  }
  out.push({ end: toUs, off: off * 1000 });
  return out;
}
