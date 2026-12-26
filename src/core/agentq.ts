// Agent data access beyond the fixed tools:
//   - `query`: the core's query plan (any dimension, filters eq/neq/in/contains/prefix, channel, time buckets) behind
//     a compact, validated JSON shape, run where the data lives (one storage request; two when a channel is named);
//   - `raw_export`: the escape hatch, download URLs of the raw day files (src/core/raw.ts) and a ready DuckDB script.
// Platform-neutral like mcp.ts: the host supplies an AgentBackend.
import { FILTER_DIMS, MAX_DAYS, addDays, bucketOffsets, dayDiff, ranges } from "./v1.ts";
import { CHANNELS, type Channel } from "./names.ts";
import type { Query } from "./engine.ts";
import { duckSnippet, duckUrls, rawPath, RAW_FORMATS, type RawFormat } from "./raw.ts";
import type { AgentBackend, ToolErrorT, Args, RangeArgFn } from "./mcp.ts";
import { can, type Role } from "./scopes.ts";
import { table } from "./text.ts";

/** dimensions of a stored hit the core can group and filter by (props: the raw JSON text of a custom event's props) */
export const Q_DIMS: readonly string[] = [...FILTER_DIMS, "ref_path", "props"];
export const TIME_GROUPS = ["hour", "day", "week", "month", "hour_of_day", "weekday"] as const;
export const Q_GROUPS: readonly string[] = [...Q_DIMS, "channel", ...TIME_GROUPS];
export const Q_FILTER_DIMS: readonly string[] = [...Q_DIMS, "channel"];
export const METRICS = ["visitors", "pageviews", "sessions", "bounce_rate", "avg_visit_s", "events"] as const;
type Metric = (typeof METRICS)[number];
export const OPS = ["eq", "neq", "in", "contains", "prefix"] as const;
type Op = (typeof OPS)[number];
const SORTABLE: readonly Metric[] = METRICS;

const DIM_ALIAS = table<string>({ page: "path", pages: "path", url: "path", pathname: "path", referrer: "ref_host", referrers: "ref_host", referer: "ref_host", source: "ref_host",
  referrer_path: "ref_path", campaign: "utm_campaign", medium: "utm_medium", entry: "entry_page", landing_page: "entry_page", exit: "exit_page", event: "event_name",
  hostname: "host", countries: "country", device_type: "device", screen: "device", properties: "props", prop: "props", channels: "channel",
  hour_of_week: "weekday", day_of_week: "weekday", dow: "weekday", date: "day", hourly: "hour", daily: "day", weekly: "week", monthly: "month", time: "day" });
const METRIC_ALIAS = table<Metric>({ visits: "sessions", unique_visitors: "visitors", uniques: "visitors", users: "visitors", views: "pageviews", page_views: "pageviews",
  bounce: "bounce_rate", bounces: "bounce_rate", bounce_rate_pct: "bounce_rate", duration: "avg_visit_s", visit_duration: "avg_visit_s", avg_duration: "avg_visit_s", time_on_site: "avg_visit_s", count: "events", conversions: "events" });
const OP_ALIAS = table<Op>({ "=": "eq", "==": "eq", equals: "eq", is: "eq", "!=": "neq", "<>": "neq", not: "neq", is_not: "neq", one_of: "in", any: "in", like: "contains", includes: "contains", starts_with: "prefix", startswith: "prefix" });
const MAX_ROWS = 1000;
const MAX_HOURS_DAYS = 31;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export const QUERY_TOOL = {
  name: "query", title: "Query (any slice)",
  description: "Any slice the fixed tools do not have: group by ONE dimension or time bucket, any metrics, AND-ed filters with operators. " +
    "Examples: {\"group_by\": \"hour_of_day\", \"filters\": [{\"dim\": \"channel\", \"value\": \"Social\"}], \"period\": \"30d\"}; " +
    "{\"group_by\": \"path\", \"filters\": [{\"dim\": \"entry_page\", \"value\": \"/\"}]} (pages read in visits that started on the home page); " +
    "{\"group_by\": \"channel\", \"metrics\": [\"sessions\", \"bounce_rate\"]}; {\"group_by\": \"ref_host\", \"from\": \"2026-10-01\", \"to\": \"2026-10-31\", \"limit\": 200}. " +
    "Semantics: filters match single hits (pageviews/events); visitors = distinct visitors with a matching pageview; sessions, bounce_rate and avg_visit_s describe the whole visits that have a matching pageview. " +
    "A referrer or channel filter matches hits that came from outside: usually the landing hit, but a return from another site within 30 min stays in the same visit, so \"visits that landed from X\" is approximate (exact: raw_export, the first pageview's ref_host). " +
    "entry_page/exit_page are visit-level. Visitors are per day: summed time buckets (week, month, hour_of_day, weekday) count a reader once per day. " +
    "Not expressible here (use raw_export): sequences inside a visit, per-visit counts of a subset of pages, cross-day retention.",
  inputSchema: { type: "object", properties: {
    site: { type: "string", description: "Site hostname; optional with one site." },
    period: { type: "string", enum: ["today", "yesterday", "7d", "30d", "90d", "12mo", "all"], default: "7d", description: "Or from/to." },
    from: { type: "string", description: "Custom range start, local date YYYY-MM-DD (with to)." },
    to: { type: "string", description: "Custom range end, local date YYYY-MM-DD, inclusive." },
    group_by: { type: "string", enum: Q_GROUPS, description: `One of: dimensions ${Q_DIMS.join(", ")}; channel; time buckets hour (ranges up to ${MAX_HOURS_DAYS} days), day, week (Mon-Sun), month, hour_of_day (0-23 local, summed over the range), weekday (Mon-Sun, summed). Leave out for totals only.` },
    metrics: { type: "array", items: { type: "string", enum: METRICS }, description: "Default [visitors, pageviews]. bounce_rate = % of visits with one pageview; avg_visit_s = mean visit length in seconds." },
    filters: { type: "array", description: "AND-ed. Each {dim, op?, value | values}: op eq (default), neq, in (values: [...]), contains, prefix (both case-sensitive). \"\" = none (no referrer, no campaign). dim channel takes eq/in with channel names, except Direct. Shorthand: {\"country\": \"DE\", \"device\": \"mobile\"} = eq filters.",
      items: { type: "object", properties: { dim: { type: "string", enum: Q_FILTER_DIMS }, op: { type: "string", enum: OPS }, value: { type: "string" }, values: { type: "array", items: { type: "string" } } }, required: ["dim"] } },
    order_by: { type: "string", enum: METRICS, description: "Rows sorted by this metric, descending (default: the first metric). Time buckets stay in time order." },
    limit: { type: "integer", minimum: 1, maximum: MAX_ROWS, default: 25 },
  } },
  annotations: { readOnlyHint: true },
};

export const RAW_TOOL = {
  name: "raw_export", title: "Raw events (escape hatch)",
  description: "Download links for every stored event (one Parquet file per local day; columns time, local_time, type, visitor, session, channel, path, ref_host, utm_*, country, city, device, browser, os, event_name, props, ...) and a ready DuckDB script that loads a date range into a table `events`. " +
    "Use when query cannot express the question (sequences, per-visit logic, cohorts). Needs a token with the raw scope (the owner grants it: `node ~/humble/cli/humble.mjs token create --scope raw`); a token without it gets forbidden_scope. " +
    "Each file is one GET with Authorization: Bearer <token>; DuckDB, pandas (pd.read_parquet with storage_options) or curl read them directly.",
  inputSchema: { type: "object", properties: {
    site: { type: "string", description: "Site hostname; optional with one site." },
    period: { type: "string", enum: ["today", "yesterday", "7d", "30d", "90d", "12mo", "all"], default: "30d", description: "Or from/to." },
    from: { type: "string", description: "Local date YYYY-MM-DD (with to)." },
    to: { type: "string", description: "Local date YYYY-MM-DD, inclusive." },
    format: { type: "string", enum: RAW_FORMATS, default: "parquet", description: "parquet (typed, smallest) or ndjson.gz / ndjson (one JSON object per line)." },
  } },
  annotations: { readOnlyHint: true },
};

// ------------------------------------------------------------------------------------------- arguments

function near(v: string, valid: readonly string[]): string | null {
  const s = v.toLowerCase();
  return valid.find((x) => x.startsWith(s) || s.startsWith(x)) ?? valid.find((x) => x.includes(s) || s.includes(x)) ?? null;
}

interface QFilter { dim: string; op: Op; values: string[] }

export function makeQueryArgs(TE: ToolErrorT) {
  const bad = (msg: string, hint: string, vv?: readonly string[]) => new TE("bad_argument", msg, hint, vv ? [...vv] : undefined);
  const dimOf = (v: unknown, valid: readonly string[], what: string): string => {
    if (typeof v !== "string") throw bad(`${what} must be a string.`, "Use one of valid_values.", valid);
    const d = DIM_ALIAS.get(v.toLowerCase()) ?? v.toLowerCase();
    if (valid.includes(d)) return d;
    const n = near(d, valid);
    throw bad(`${what} ${JSON.stringify(v)} is not supported.`, n ? `Did you mean "${n}"?` : "Use one of valid_values.", valid);
  };
  const metricsOf = (v: unknown): Metric[] => {
    if (v === undefined || v === null) return ["visitors", "pageviews"];
    const arr = typeof v === "string" ? [v] : v;
    if (!Array.isArray(arr) || !arr.length) throw bad("metrics must be a non-empty array of metric names.", "Example: [\"visitors\", \"bounce_rate\"].", METRICS);
    return [...new Set(arr.map((m) => {
      const k = typeof m === "string" ? (METRIC_ALIAS.get(m.toLowerCase()) ?? m.toLowerCase()) : m;
      if (!(METRICS as readonly unknown[]).includes(k)) throw bad(`metric ${JSON.stringify(m)} is not supported.`, "Use metrics from valid_values; ratios like views per visit are pageviews / sessions.", METRICS);
      return k as Metric;
    }))];
  };
  const filtersOf = (v: unknown): QFilter[] => {
    if (v === undefined || v === null) return [];
    const list: unknown[] = Array.isArray(v) ? v : typeof v === "object" ? Object.entries(v as object).map(([dim, x]) => (Array.isArray(x) ? { dim, op: "in", values: x } : { dim, value: x })) : [null];
    if (list.length > 12) throw bad("at most 12 filters.", "Combine values of one dimension with op in.");
    return list.map((f: any) => {
      if (!f || typeof f !== "object") throw bad("each filter is an object {dim, op?, value | values}.", "Example: {\"dim\": \"country\", \"value\": \"DE\"}.");
      const dim = dimOf(f.dim, Q_FILTER_DIMS, "filter dim");
      const op0 = f.op === undefined || f.op === null ? (Array.isArray(f.values) ? "in" : "eq") : String(f.op).toLowerCase();
      const op = (OP_ALIAS.get(op0) ?? op0) as Op;
      if (!OPS.includes(op)) throw bad(`op ${JSON.stringify(f.op)} is not supported.`, op0 === "not_in" || op0 === "nin" ? "Use one neq filter per excluded value." : "Use one of valid_values.", OPS);
      let values: unknown[] = op === "in" ? f.values ?? (f.value !== undefined ? [f.value] : undefined) : [f.value ?? (Array.isArray(f.values) && f.values.length === 1 ? f.values[0] : undefined)];
      if (!Array.isArray(values) || !values.length || values.length > 500 || values.some((x) => typeof x !== "string" || x.length > 1000))
        throw bad(`filter ${dim}: ${op === "in" ? "values must be 1-500 strings" : "value must be a string"}.`, "\"\" means none (no referrer, no campaign).");
      if (dim === "channel") {
        if (op !== "eq" && op !== "in") throw bad("a channel filter takes op eq or in.", "Example: {\"dim\": \"channel\", \"value\": \"Search\"}.");
        values = values.map((x) => {
          const c = CHANNELS.find((y) => y.toLowerCase() === String(x).toLowerCase() || (String(x).toLowerCase() === "ai" && y === "AI assistants"));
          if (!c) throw bad(`channel ${JSON.stringify(x)} is not a channel.`, "Use one of valid_values.", CHANNELS);
          if (c === "Direct") throw bad("Direct cannot be a filter: a hit without a referrer is also every page after the first of a visit.", "Use group_by channel (Direct is the remainder there), or filter {dim: \"ref_host\", value: \"\"} knowing it matches inner pages too, or raw_export.", CHANNELS.filter((x) => x !== "Direct"));
          return c;
        });
      }
      return { dim, op, values: values as string[] };
    });
  };
  return { dimOf, metricsOf, filtersOf, bad };
}

// ------------------------------------------------------------------------------------------- running

type R = { key: string; visitors: number; pageviews: number; sessions: number; bounces: number; duration_us: number; events: number };
const ZERO = () => ({ visitors: 0, pageviews: 0, sessions: 0, bounces: 0, duration_us: 0, events: 0 });
const add = (a: R, b: any) => { for (const k of ["visitors", "pageviews", "sessions", "bounces", "duration_us", "events"] as const) a[k] += b?.[k] ?? 0; return a; };
const round1 = (x: number) => Math.round(x * 10) / 10;
function metricsOut(r: Omit<R, "key">, ms: Metric[]) {
  const o: Record<string, number | null> = {};
  for (const m of ms) {
    if (m === "bounce_rate") o.bounce_rate = r.sessions ? round1((100 * r.bounces) / r.sessions) : null;
    else if (m === "avg_visit_s") o.avg_visit_s = r.sessions ? Math.round(r.duration_us / r.sessions / 1e6) : null;
    else o[m] = r[m];
  }
  return o;
}
const sortVal = (r: R, m: Metric) => (m === "bounce_rate" ? (r.sessions ? r.bounces / r.sessions : -1) : m === "avg_visit_s" ? (r.sessions ? r.duration_us / r.sessions : -1) : r[m]);

/** a channel set -> the hits it matches: [hits without utm_medium from these hosts], [hits with these utm_mediums] */
function channelParts(chs: string[], hosts: string[], mediums: string[], of: { hosts: Channel[]; mediums: Channel[] }) {
  const set = new Set(chs);
  return { hosts: hosts.filter((h, i) => h && set.has(of.hosts[i])), mediums: mediums.filter((m, i) => m && set.has(of.mediums[i])) };
}
/** core filter sets (OR-ed by the caller: summed) for a channel set; [] = matches nothing */
function channelFilterSets(p: { hosts: string[]; mediums: string[] }) {
  const out: { dim: string; op: string; values: string[] }[][] = [];
  if (p.hosts.length) out.push([{ dim: "utm_medium", op: "eq", values: [""] }, { dim: "ref_host", op: "in", values: p.hosts }]);
  if (p.mediums.length) out.push([{ dim: "utm_medium", op: "in", values: p.mediums }]);
  return out;
}

export async function runQueryTool(site: string, a: Args, b: AgentBackend, now: number, TE: ToolErrorT, rangeArg: RangeArgFn) {
  const { dimOf, metricsOf, filtersOf, bad } = makeQueryArgs(TE);
  const group = a.group_by === undefined || a.group_by === null || a.group_by === "" ? null : dimOf(a.group_by, Q_GROUPS, "group_by");
  const metrics = metricsOf(a.metrics);
  const filters = filtersOf(a.filters);
  if (filters.filter((f) => f.dim === "channel").length > 1) throw bad("one channel filter at most.", "Name several channels in one filter: {\"dim\": \"channel\", \"op\": \"in\", \"values\": [\"Search\", \"Social\"]}.");
  const order: Metric = a.order_by === undefined || a.order_by === null ? (group === "event_name" || (group === "props" && !metrics.includes("visitors")) ? "events" : metrics[0])
    : (() => { const m = metricsOf([a.order_by])[0]; if (!SORTABLE.includes(m)) throw bad("order_by: a metric.", "", METRICS); return m; })();
  if (a.limit !== undefined && a.limit !== null && (typeof a.limit !== "number" || !Number.isInteger(a.limit) || a.limit < 1 || a.limit > MAX_ROWS)) throw bad(`limit must be an integer 1-${MAX_ROWS}.`, "Default 25.");
  const limit = (a.limit as number) ?? 25;
  const q = rangeArg({ period: a.period, from: a.from, to: a.to });
  const first = q.period === "all" && b.first ? await b.first(site) : null;
  const r = ranges(q, b.tz, now, first);
  if (group === "hour" && r.days > MAX_HOURS_DAYS) throw bad(`group_by hour covers at most ${MAX_HOURS_DAYS} days (this range has ${r.days}).`, "Use hour_of_day for a daily profile, or day.", [...TIME_GROUPS]);
  if (group === "channel" && filters.some((f) => f.dim === "channel")) throw bad("group_by channel with a channel filter says nothing new.", "Drop one of them.");
  const base = { site, tz: b.tz, from: r.fromUs, to: r.toUs };
  const notes: string[] = [];

  // pass 1 (only with a channel): which referrer hosts and utm_mediums the range has
  const needCh = group === "channel" || filters.some((f) => f.dim === "channel");
  let hosts: string[] = [], mediums: string[] = [];
  if (needCh) {
    const [h, m] = await b.query(site, [
      { ...base, id: "ch:hosts", group_by: "ref_host", filters: [{ dim: "utm_medium", op: "eq", values: [""] }], order_by: "visitors", limit: 0 },
      { ...base, id: "ch:mediums", group_by: "utm_medium", order_by: "visitors", limit: 0 }]);
    hosts = h.map((x: any) => x.key);
    mediums = m.map((x: any) => x.key);
  }
  const of = b.channels(hosts, mediums);
  // user filters -> core filter sets (a channel filter may need two sets: summed, an upper bound for visitors)
  let sets: { dim: string; op: string; values: string[] }[][] = [[]];
  let empty = false;
  for (const f of filters) {
    if (f.dim !== "channel") { sets = sets.map((s) => [...s, { dim: f.dim, op: f.op, values: f.values }]); continue; }
    const cs = channelFilterSets(channelParts(f.values, hosts, mediums, of));
    if (!cs.length) empty = true;
    if (cs.length > 1) notes.push("This channel is reached both by referrer and by utm_medium; the two parts are added, so a visitor who came both ways counts twice.");
    sets = sets.flatMap((s) => cs.map((c) => [...s, ...c]));
  }
  const qOf = (id: string, fs: any[], g?: string, extra: Partial<Query> = {}): Query => ({ ...base, id, filters: fs, ...(g ? { group_by: g, order_by: order === "events" ? "events" : "visitors", limit: 0 } : {}), ...extra });

  const time = (TIME_GROUPS as readonly string[]).includes(group ?? "") ? group : null;
  const coreGroup = !group ? undefined : time ? (group === "hour" || group === "hour_of_day" ? "time:hour" : "time:day") : group === "channel" ? undefined : group;
  const qs: Query[] = [];
  if (!empty) {
    sets.forEach((s, i) => qs.push(qOf("totals:" + i, s)));
    if (coreGroup) sets.forEach((s, i) => qs.push(qOf("rows:" + i, s, coreGroup)));
  }
  // group by channel: one totals query per channel present (Direct = the remainder)
  const chList: Channel[] = [];
  if (group === "channel" && !empty) {
    for (const c of CHANNELS) {
      if (c === "Direct") continue;
      const cs = channelFilterSets(channelParts([c], hosts, mediums, of));
      if (!cs.length) continue;
      chList.push(c);
      sets.forEach((s, i) => cs.forEach((x, j) => qs.push(qOf(`ch:${c}:${i}:${j}`, [...s, ...x]))));
    }
  }
  const res = qs.length ? await b.query(site, qs) : [];
  const byId = new Map<string, any[]>(qs.map((x, i) => [x.id!, res[i]]));
  const totals = sets.reduce((t, _, i) => add(t, byId.get("totals:" + i)?.[0]), { key: "", ...ZERO() } as R);

  let rows: R[] = [];
  let distinct = 0;
  if (coreGroup) {
    const m = new Map<string, R>();
    sets.forEach((_, i) => { for (const x of byId.get("rows:" + i) ?? []) add(m.get(x.key) ?? m.set(x.key, { key: x.key, ...ZERO() }).get(x.key)!, x); });
    rows = [...m.values()];
  } else if (group === "channel") {
    const other = { key: "", ...ZERO() } as R;
    for (const c of chList) {
      const row = { key: c, ...ZERO() } as R;
      for (const x of qs) if (x.id!.startsWith(`ch:${c}:`)) add(row, byId.get(x.id!)?.[0]);
      add(other, row);
      if (row.visitors || row.pageviews || row.events) rows.push(row);
    }
    const direct: R = { key: "Direct", visitors: Math.max(0, totals.visitors - other.visitors), pageviews: Math.max(0, totals.pageviews - other.pageviews), sessions: Math.max(0, totals.sessions - other.sessions),
      bounces: Math.max(0, totals.bounces - other.bounces), duration_us: Math.max(0, totals.duration_us - other.duration_us), events: Math.max(0, totals.events - other.events) };
    if (direct.visitors || direct.pageviews || direct.events) rows.push(direct);
    notes.push("Channel rows are visits by their landing hit's referrer or utm_medium; Direct = everything else (totals minus the other channels). A reader who came from two channels in a day counts in both.");
  }

  // time buckets: every bucket in time order (zeros included); summed groups fold the hourly / daily rows
  let out: Record<string, unknown>[];
  if (time) {
    const by = new Map(rows.map((x) => [String(x.key).slice(0, time === "hour" || time === "hour_of_day" ? 13 : 10), x]));
    const buckets: R[] = [];
    if (time === "hour") {
      for (let d = 0; d < r.days; d++) for (let h = 0; h < 24; h++) { const k = `${addDays(r.from, d)}T${String(h).padStart(2, "0")}`; buckets.push({ ...(by.get(k) ?? ZERO()), key: k + ":00" } as R); }
    } else if (time === "day") {
      for (let d = 0; d < r.days; d++) { const k = addDays(r.from, d); buckets.push({ ...(by.get(k) ?? ZERO()), key: k } as R); }
    } else if (time === "week" || time === "month") {
      for (const [s, e] of bucketOffsets(r.from, r.days, time)) {
        const x = { key: time === "month" ? addDays(r.from, s).slice(0, 7) : addDays(r.from, s), ...ZERO() } as R;
        for (let d = s; d < e; d++) add(x, by.get(addDays(r.from, d)));
        buckets.push(x);
      }
    } else if (time === "hour_of_day") {
      for (let h = 0; h < 24; h++) buckets.push({ key: String(h), ...ZERO() } as R);
      for (const x of rows) add(buckets[+String(x.key).slice(11, 13)], x);
    } else {
      for (let w = 0; w < 7; w++) buckets.push({ key: WEEKDAYS[w], ...ZERO() } as R);
      for (const x of rows) { const d = new Date(String(x.key).slice(0, 10) + "T00:00:00Z").getUTCDay(); add(buckets[(d + 6) % 7], x); }
    }
    if (time !== "hour" && time !== "day") notes.push("Buckets sum days: visitors here are visitor-days (a reader on 3 days counts 3 times).");
    if (time === "week") notes.push("Weeks start on Monday; the first and last may be partial (clipped to the range).");
    distinct = buckets.length;
    out = buckets.slice(0, MAX_ROWS).map((x) => ({ [time]: time === "hour_of_day" ? +x.key : x.key, ...metricsOut(x, metrics) }));
  } else if (group) {
    let rs = group === "event_name" ? rows.filter((x) => x.key !== "") : rows;
    rs = rs.sort((x, y) => sortVal(y, order) - sortVal(x, order) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    distinct = rs.length;
    out = rs.slice(0, limit).map((x) => ({ [group]: x.key === "" ? "(none)" : x.key, ...metricsOut(x, metrics) }));
    if (rs.length > limit) notes.push(`Showing ${limit} of ${rs.length} rows; raise limit (max ${MAX_ROWS}) for more.`);
  } else out = [];
  if (sets.length > 1 && !notes.some((n) => n.startsWith("This channel"))) notes.push("Visitors are summed over two filter parts: an upper bound.");
  if (group && group !== "event_name" && (order === "events" || metrics.includes("events"))) notes.push("events counts custom events (not pageviews).");
  if (empty) notes.push("No hit in this range matches the channel filter.");
  return {
    site, tz: b.tz, period: { name: q.period, from: r.from, to: r.to, days: r.days },
    ...(group ? { group_by: group } : {}), metrics, ...(filters.length ? { filters: filters.map((f) => ({ dim: f.dim, op: f.op, ...(f.op === "in" ? { values: f.values } : { value: f.values[0] }) })) } : {}),
    totals: metricsOut(totals, metrics),
    ...(group ? { distinct_keys: distinct, shown: out.length, rows: out } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

// ------------------------------------------------------------------------------------------- raw export

export async function runRawTool(site: string, a: Args, b: AgentBackend, now: number, role: string, TE: ToolErrorT, rangeArg: RangeArgFn) {
  if (!can(role as Role, "raw"))
    throw new TE("forbidden_scope", "The raw events need the owner key or a token with the raw scope; this token has no raw scope (aggregates only).",
      "Ask the owner to run `node ~/humble/cli/humble.mjs token create --scope raw --name <agent>` and to register that token for you; until then, use query.");
  const f = (a.format ?? "parquet") as RawFormat;
  if (!RAW_FORMATS.includes(f)) throw new TE("bad_argument", `format ${JSON.stringify(a.format)} is not supported.`, "Use parquet unless your reader needs JSON lines.", [...RAW_FORMATS]);
  const q = rangeArg({ period: a.period ?? (a.from !== undefined ? undefined : "30d"), from: a.from, to: a.to });
  const first = q.period === "all" && b.first ? await b.first(site) : null;
  const r = ranges(q, b.tz, now, first);
  if (r.days > MAX_DAYS) throw new TE("bad_argument", "range too long.", `At most ${MAX_DAYS} days.`);
  const base = b.apiBase ?? "";
  const url = (d: string) => base + rawPath(site, d, f);
  const days = dayDiff(r.from, r.to) + 1;
  return {
    site, tz: b.tz, period: { name: q.period, from: r.from, to: r.to, days }, format: f,
    auth: "Authorization: Bearer <your token> (the same token you use for this MCP); never put it in a URL you share.",
    url_template: base + rawPath(site, "{YYYY-MM-DD}", f),
    ...(days <= 7 ? { urls: Array.from({ length: days }, (_, i) => url(addDays(r.from, i))) } : { first_url: url(r.from), last_url: url(r.to) }),
    duckdb: f === "parquet" ? duckSnippet(base, site, r.from, r.to) : `-- ${f}: read_json(${duckUrls(base, site, r.from, r.to, f)}, format = 'newline_delimited')`,
    python: `import duckdb; con = duckdb.connect(); con.execute("""${f === "parquet" ? duckSnippet(base, site, r.from, r.to).replace(/\n/g, " ") : "..."}"""); print(con.sql("SELECT type, count(*) FROM events GROUP BY 1"))`,
    columns: "time (UTC), local_time (site tz wall clock), type (pageview|event), visitor (rotates each UTC day), session (visitor+start; 30 min inactivity), channel (hit with a referrer or utm_medium, else null), path, host, ref_host, ref_path, country, city, os, os_version, browser, browser_version, device, utm_medium, utm_source, utm_campaign, utm_content, utm_term, event_name, props (JSON text). Empty = null.",
    notes: [
      "One file per local day; a day before the first event or with no events is a valid empty file; days after today are refused.",
      "Session-level answers: GROUP BY session. A visit's channel is its first hit with a non-null channel; no such hit = Direct.",
      "Visitors rotate daily (no cookies): a reader on two days is two visitor ids; count readers per day, never across days.",
      `Each file is one Worker + one storage request; ${days} files for this range.`,
    ],
  };
}
