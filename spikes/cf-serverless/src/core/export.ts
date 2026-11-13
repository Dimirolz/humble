// Raw export (GET /api/v1/export?day=): one local day's events as NDJSON, decoded from the very
// records the core stores (core/hbcore/src/event.rs `encode`: the go-columnar-v3 log record). Platform-neutral:
// any adapter feeds it the day's segment objects (through the core's `events` op) and its log tail.
import { Core, OP, unframe } from "./wasm.ts";
import type { DayRow, LogRecord, Storage } from "./interfaces.ts";
import { DAY_US } from "./interfaces.ts";

export const EVENT_DIMS = ["path", "host", "ref_host", "ref_path", "country", "city", "os", "os_version", "browser", "browser_version", "device",
  "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "event_name", "props"] as const;

export interface RawEvent { ts: number; type: number; visitor: string; strs: string[] }

const td = new TextDecoder();
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const hex = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i++) s += HEX[b[i]]; return s; };

/** short ASCII strings without a TextDecoder call (a call costs more than the copy raw files) */
function ascii(b: Uint8Array, p: number, n: number): string | null {
  let s = "";
  for (let i = p; i < p + n; i++) {
    const c = b[i];
    if (c >= 0x80) return null;
    s += String.fromCharCode(c);
  }
  return s;
}

/** decodes one stored event record (see event.rs decode) */
export function decodeEvent(b: Uint8Array): RawEvent {
  let p = 0;
  const bad = () => new Error("export: bad event record");
  const uv = (): number => {
    let x = 0, s = 1;
    for (let i = 0; i < 10; i++) {
      if (p >= b.length) throw bad();
      const c = b[p++];
      x += (c & 0x7f) * s;
      if (c < 0x80) return x;
      s *= 128;
    }
    throw bad();
  };
  const str = () => {
    const n = uv();
    if (p + n > b.length) throw bad();
    const s = n === 0 ? "" : n <= 96 ? ascii(b, p, n) ?? td.decode(b.subarray(p, p + n)) : td.decode(b.subarray(p, p + n));
    p += n;
    return s;
  };
  if (b[p++] !== 1) throw bad();
  uv(); // LSN
  str(); // site
  const type = b[p++];
  const z = uv();
  const ts = z % 2 === 0 ? z / 2 : -(z + 1) / 2; // zigzag (Go binary.PutVarint)
  if (p + 17 > b.length) throw bad();
  const visitor = hex(b.subarray(p, p + 16));
  const has = b[p + 16];
  p += 17 + (has === 1 ? 16 : 0);
  const n = uv();
  const strs: string[] = [];
  for (let i = 0; i < n; i++) strs.push(str());
  return { ts, type, visitor, strs };
}

/** one NDJSON line: time (ISO, UTC) and µs, pageview or event, the day's visitor id (rotates daily), non-empty fields */
export function eventJson(e: RawEvent): string {
  const o: Record<string, unknown> = { t: new Date(Math.floor(e.ts / 1000)).toISOString(), ts: e.ts, type: e.type === 0 ? "pageview" : "event", visitor: e.visitor };
  e.strs.forEach((s, i) => { if (s && i < EVENT_DIMS.length) o[EVENT_DIMS[i]] = s; });
  return JSON.stringify(o);
}

/**
 * The events of [fromUs, toUs) of one site, sorted by time: every non-rollup segment of the UTC days it touches,
 * decoded by the core, plus the log tail of those days. Segments and tail are disjoint (the manifest swap trims the
 * log), the same set the query engine reads.
 */
export async function exportEvents(core: Core, st: Storage, site: string, fromUs: number, toUs: number): Promise<RawEvent[]> {
  const d0 = Math.floor(fromUs / DAY_US), d1 = Math.floor((toUs - 1) / DAY_US);
  const snap = await st.snapshot(site, d0, d1);
  const out: RawEvent[] = [];
  const keep = (e: RawEvent) => { if (e.ts >= fromUs && e.ts < toUs) out.push(e); };
  for (const r of snap.rows as DayRow[]) {
    if (r.site !== site || r.day < d0 || r.day > d1) continue;
    for (const g of r.segs) {
      if (g.rollupOnly || g.tmax < fromUs || g.tmin >= toUs) continue;
      const obj = await st.getObject(g.k);
      if (!obj) throw new Error(`export: object ${g.k} missing`);
      const rep = core.call(OP.events, {}, [obj[0]]);
      for (const rec of unframe(rep.bufs[0])) keep(decodeEvent(rec));
    }
  }
  for (const t of snap.tail as LogRecord[]) if (t.site === site && t.day >= d0 && t.day <= d1) keep(decodeEvent(t.data));
  out.sort((a, b) => a.ts - b.ts || (a.visitor < b.visitor ? -1 : a.visitor > b.visitor ? 1 : 0));
  return out;
}
