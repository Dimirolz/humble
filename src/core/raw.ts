// The escape hatch: every stored event of one local day, as a file a local DuckDB, pandas or a
// plain script reads directly. It reads the same segments and log tail as
// the query engine (src/core/export.ts).
//
//   GET <base>/_a/api/v1/raw/<site>/<YYYY-MM-DD>.parquet     (or .ndjson.gz, .ndjson)
//
// One file per local day keeps one request's work bounded at any range: a year is 365 small requests, each one
// Worker + one DO request. Columns (null = empty):
//   time        TIMESTAMP (UTC, µs)          local_time  TIMESTAMP (wall clock in the site's tz, no zone)
//   type        'pageview' | 'event'          visitor     the day's visitor id (rotates every UTC day: no cross-day joins)
//   session     visitor + session start: the core's sessions (30 minutes of inactivity end one; never past UTC midnight)
//   channel     the hit's channel (core/rules/src/channels.rs) when it has a referrer or a utm_medium; null on internal hits
//   path host ref_host ref_path country city os os_version browser browser_version device
//   utm_medium utm_source utm_campaign utm_content utm_term event_name props (JSON text)
import { parquetWriteBuffer } from "../vendor/parquet-writer.js";
import { EVENT_DIMS, decodeEvent, type RawEvent } from "./export.ts";
import { Core, OP, unframe } from "./wasm.ts";
import { askChannels } from "./channels.ts";
import { tzSpans } from "./tz.ts";
import type { DayRow, LogRecord, Storage } from "./interfaces.ts";
import { DAY_US } from "./interfaces.ts";

export const RAW_FORMATS = ["parquet", "ndjson.gz", "ndjson"] as const;
export type RawFormat = (typeof RAW_FORMATS)[number];
export const RAW_VERSION = "humble-raw/1";
const GAP_US = 1_800_000_000; // core/hbcore/src/event.rs GAP_US: a gap of more than 30 minutes starts a session
const I_REF_HOST = EVENT_DIMS.indexOf("ref_host"), I_MEDIUM = EVENT_DIMS.indexOf("utm_medium");

/** the path of one day's file under the API base: raw/<site>/<day>.<format> */
export const RAW_PATH = /^\/api\/v1\/raw\/([^/]{1,253})\/(\d{4}-\d{2}-\d{2})\.(parquet|ndjson\.gz|ndjson)$/;
export const rawPath = (site: string, day: string, f: RawFormat = "parquet") => `/api/v1/raw/${encodeURIComponent(site)}/${day}.${f}`;

export interface RawDay { evs: RawEvent[]; session: string[]; channel: (string | null)[]; ident: string; ms?: Record<string, number> }
const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** the stored data a day file is made of: the snapshot and its identity (segment keys + tail ids; equal idents = equal files) */
export async function rawSnapshot(st: Storage, site: string, fromUs: number, toUs: number) {
  const d0 = Math.floor(fromUs / DAY_US), d1 = Math.floor((toUs - 1) / DAY_US);
  const snap = await st.snapshot(site, d0, d1);
  const rows = (snap.rows as DayRow[]).filter((r) => r.site === site && r.day >= d0 && r.day <= d1);
  const tail = (snap.tail as LogRecord[]).filter((t) => t.site === site && t.day >= d0 && t.day <= d1);
  const id = rows.flatMap((r) => r.segs.filter((g) => !g.rollupOnly).map((g) => g.k.slice(g.k.lastIndexOf("/") + 1)));
  id.push(`t${tail.length}:${tail.reduce((m, t, i) => Math.max(m, t.id ?? i + 1), 0)}`);
  return { rows, tail, ident: id.join(",") };
}

/**
 * The events of [fromUs, toUs) with their session ids. Sessions are cut over the whole UTC days the range touches
 * (the core's unit), so a session that crosses a local midnight has the same id in both days' files.
 */
export async function rawEvents(core: Core, st: Storage, site: string, fromUs: number, toUs: number, s?: Awaited<ReturnType<typeof rawSnapshot>>): Promise<RawDay> {
  const { rows, tail, ident } = s ?? (await rawSnapshot(st, site, fromUs, toUs));
  const ms: Record<string, number> = { read: 0, core: 0, decode: 0 };
  let t0 = clock();
  const all: RawEvent[] = [];
  for (const r of rows)
    for (const g of r.segs) {
      if (g.rollupOnly) continue;
      const obj = await st.getObject(g.k);
      if (!obj) throw new Error(`raw: object ${g.k} missing`);
      const t1 = clock();
      ms.read += t1 - t0;
      const rep = core.call(OP.events, {}, [obj[0]]);
      const t2 = clock();
      ms.core += t2 - t1;
      for (const rec of unframe(rep.bufs[0])) all.push(decodeEvent(rec));
      t0 = clock();
      ms.decode += t0 - t2;
    }
  for (const t of tail) all.push(decodeEvent(t.data));
  t0 = clock();
  // sessions: by (visitor, time); visitor ids rotate per UTC day, so a visitor never spans two loaded days
  const ix = all.map((_, i) => i).sort((a, b) => (all[a].visitor < all[b].visitor ? -1 : all[a].visitor > all[b].visitor ? 1 : all[a].ts - all[b].ts));
  const sess = new Array<string>(all.length);
  let start = 0;
  for (let j = 0; j < ix.length; j++) {
    const e = all[ix[j]], p = j ? all[ix[j - 1]] : null;
    if (!p || p.visitor !== e.visitor || e.ts - p.ts > GAP_US) start = e.ts;
    sess[ix[j]] = e.visitor.slice(0, 16) + Math.floor(start / 1e6).toString(36);
  }
  const keep = all.map((_, i) => i).filter((i) => all[i].ts >= fromUs && all[i].ts < toUs)
    .sort((a, b) => all[a].ts - all[b].ts || (all[a].visitor < all[b].visitor ? -1 : all[a].visitor > all[b].visitor ? 1 : 0));
  const evs = keep.map((i) => all[i]);
  // a day has few different referrers and mediums: each is asked once
  const values = (dim: number) => [...new Set(evs.map((e) => e.strs[dim]).filter(Boolean))];
  const hosts = values(I_REF_HOST), mediums = values(I_MEDIUM);
  const of = askChannels(core)(hosts, mediums);
  const ofHost = new Map(hosts.map((h, i) => [h, of.hosts[i]])), ofMedium = new Map(mediums.map((m, i) => [m, of.mediums[i]]));
  ms.sessions = clock() - t0;
  return { ms,
    evs, session: keep.map((i) => sess[i]),
    channel: evs.map((e) => (e.strs[I_MEDIUM] ? ofMedium.get(e.strs[I_MEDIUM])! : e.strs[I_REF_HOST] ? ofHost.get(e.strs[I_REF_HOST])! : null)),
    ident,
  };
}

const iso = (us: number) => new Date(Math.floor(us / 1000)).toISOString().replace("Z", "") + String(us % 1000).padStart(3, "0");
/** the wall-clock time in tz (µs since the epoch as if it were UTC), from the offset spans of the file's range */
function localizer(d: RawDay, tz: string): (us: number) => number {
  if (!d.evs.length) return (us) => us;
  const spans = tzSpans(tz, d.evs[0].ts, d.evs[d.evs.length - 1].ts + 1);
  return (us) => { for (const s of spans) if (us < s.end) return us + s.off; return us + spans[spans.length - 1].off; };
}

/** one JSON object per line: the same columns, empty strings left out */
export function rawNdjson(d: RawDay, tz: string): string {
  let s = "";
  const localUs = localizer(d, tz);
  d.evs.forEach((e, i) => {
    const o: Record<string, unknown> = { time: iso(e.ts) + "Z", local_time: iso(localUs(e.ts)), type: e.type === 0 ? "pageview" : "event", visitor: e.visitor, session: d.session[i] };
    if (d.channel[i]) o.channel = d.channel[i];
    e.strs.forEach((v, k) => { if (v && k < EVENT_DIMS.length) o[EVENT_DIMS[k]] = v; });
    s += JSON.stringify(o) + "\n";
  });
  return s;
}

const tsCol = (utc: boolean) => ({ type: "INT64", repetition_type: "REQUIRED", logical_type: { type: "TIMESTAMP", isAdjustedToUTC: utc, unit: "MICROS" } });
const strCol = (required = false) => ({ type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: required ? "REQUIRED" : "OPTIONAL" });

/** Parquet: dictionary-encoded strings, snappy pages, one row group per 100k rows; an empty day is a valid empty file */
export function rawParquet(d: RawDay, tz: string, site: string, day: string): Uint8Array {
  const n = d.evs.length;
  const time = new BigInt64Array(n), local = new BigInt64Array(n), localUs = localizer(d, tz);
  d.evs.forEach((e, i) => { time[i] = BigInt(e.ts); local[i] = BigInt(localUs(e.ts)); });
  const col = (k: number) => d.evs.map((e) => e.strs[k] || null);
  // times are sorted (delta-packed: ~2 bytes a row); visitor and session repeat per row of a visit (dictionary)
  const cols: { name: string; data: unknown[] | ArrayLike<unknown>; el: Record<string, unknown>; encoding?: string }[] = [
    { name: "time", data: time, el: tsCol(true), encoding: "DELTA_BINARY_PACKED" },
    { name: "local_time", data: local, el: tsCol(false), encoding: "DELTA_BINARY_PACKED" },
    { name: "type", data: d.evs.map((e) => (e.type === 0 ? "pageview" : "event")), el: strCol(true) },
    { name: "visitor", data: d.evs.map((e) => e.visitor), el: strCol(true), encoding: "RLE_DICTIONARY" },
    { name: "session", data: d.session, el: strCol(true), encoding: "RLE_DICTIONARY" },
    { name: "channel", data: d.channel, el: strCol() },
    ...EVENT_DIMS.map((name, k) => ({ name, data: col(k), el: strCol() })),
  ];
  const buf = parquetWriteBuffer({
    columnData: cols.map((c) => ({ name: c.name, data: c.data, nullable: c.el.repetition_type !== "REQUIRED", ...(c.encoding ? { encoding: c.encoding } : {}) })),
    schema: [{ name: "root", num_children: cols.length }, ...cols.map((c) => ({ name: c.name, ...c.el }))],
    rowGroupSize: 100_000,
    statistics: false,
    kvMetadata: [{ key: "humble", value: JSON.stringify({ format: RAW_VERSION, site, day, tz }) }],
    createdBy: "humble " + RAW_VERSION,
  });
  return new Uint8Array(buf);
}

/** gzip through the platform's CompressionStream (Workers, Node 18+, browsers) */
export async function gzip(s: string): Promise<Uint8Array> {
  const cs = new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(cs).arrayBuffer());
}

export async function rawFile(d: RawDay, f: RawFormat, tz: string, site: string, day: string): Promise<Uint8Array> {
  if (f === "parquet") return rawParquet(d, tz, site, day);
  const s = rawNdjson(d, tz);
  return f === "ndjson" ? new TextEncoder().encode(s) : gzip(s);
}

export const RAW_TYPES: Record<RawFormat, string> = { parquet: "application/vnd.apache.parquet", "ndjson.gz": "application/gzip", ndjson: "application/x-ndjson; charset=utf-8" };

// ------------------------------------------------------------------------------------- the agent recipe

/** a DuckDB SQL list expression of every day's URL in [from, to] (constant-folded, so read_parquet takes it) */
export function duckUrls(base: string, site: string, from: string, to: string, f: RawFormat = "parquet"): string {
  const pre = `${base}/api/v1/raw/${encodeURIComponent(site)}/`.replace(/%/g, "%%");
  return `[strftime(d, '${pre}%Y-%m-%d.${f}') for d in range(DATE '${from}', DATE '${to}' + 1, INTERVAL 1 DAY)]`;
}

/** the ready DuckDB script: secret with the bearer header, one GET per file (force_download; without it DuckDB sends
 *  HEAD + a range GET + a GET per file), a table `events`. No comments: agents paste it into one-line strings. */
export function duckSnippet(base: string, site: string, from: string, to: string, token = "<raw token>"): string {
  const scope = `${base}/api/v1/raw/`;
  return [
    "INSTALL httpfs; LOAD httpfs;",
    `CREATE OR REPLACE SECRET humble (TYPE http, EXTRA_HTTP_HEADERS MAP {'Authorization': 'Bearer ${token}'}, SCOPE '${scope}');`,
    "SET force_download = true;",
    `CREATE OR REPLACE TABLE events AS SELECT * FROM read_parquet(${duckUrls(base, site, from, to)});`,
  ].join("\n");
}
