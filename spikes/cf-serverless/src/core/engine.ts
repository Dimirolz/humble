// The serverless core's orchestration: pure logic over Storage, Clock and the Wasm core. Every
// JS-hosted target (Cloudflare, Vercel, Netlify, Deno, the browser) runs this file unchanged.
//
// v0.2 compaction is an LSM with one bounded step per run (`tick`), so CPU per Worker invocation stays
// flat at any traffic:
//   L0     the log becomes one small part per (site, day) when N events wait or the oldest is T old;
//   merge  an open day's run of small parts (contiguous in log order) becomes one bigger segment (<= M);
//   seal   a closed day becomes S = ceil(n / M) visitor-range shards with rollups: segments spanning
//          several shard ranges are split first (one per run), then each range is merged (one per run).
// Shards of a sealed day are additive (visitor ids rotate daily, sessions stay inside a visitor), so
// rollups stay exact. Each step writes its objects (content-hash keys) before the atomic manifest commit
// that swaps them in; the log is trimmed only after the commit, so a crash anywhere neither loses nor
// double-counts an event, and a retried step rewrites the very same keys.
import { Core, OP, CoreError, frame } from "./wasm.ts";
import { tzSpans } from "./tz.ts";
import type { Storage, Clock, Config, State, DayRow, Seg, LogRecord, LogPos, Versioned } from "./interfaces.ts";
import { DAY_US, FULL_HI } from "./interfaces.ts";
import type { FxItem } from "./fx.ts";

export interface Facts {
  body: string;
  ua: string;
  ip: string;
  country: string;
  city: string;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** content-hash key of an object: site/day/sha256[:16 bytes] */
export async function objectKey(site: string, day: number, bytes: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return `${encodeURIComponent(site)}/${day}/${hex(h.subarray(0, 16))}`;
}

/** events ingested within this margin of a run may still be in flight to the log */
/** Replaced objects stay readable this long: a browser that loaded the manifest just before a merge still finishes its sync. */
export const TRASH_GRACE_US = 15 * 60_000_000;
const GC_EVERY_US = DAY_US;
const DRAIN_MARGIN_US = 60_000_000;
const workKey = (site: string, day: number) => site + "\u0000" + day;
const fromWork = (w: string) => {
  const i = w.lastIndexOf("\u0000");
  return { site: w.slice(0, i), day: +w.slice(i + 1) };
};

// per isolate/process: the day's salt is read once, not per request
const saltCache = new Map<number, string>();

export interface StepStats {
  action: "idle" | "l0" | "merge" | "split" | "seal" | "rollup" | "migrate" | "conflict";
  site?: string;
  day?: number;
  inputs: number;
  outputs: number;
  events: number; // events read from the log (l0) or in the inputs
  outEvents: number;
  bytesIn: number;
  bytesOut: number;
  coreMs: number;
  wallMs: number;
  more: boolean; // another step has work right now
}

export interface SegReply {
  level: number;
  lo: number;
  hi: number;
  tmin: number;
  tmax: number;
  n: number;
  visitors: number;
  sessions: number;
  len: number;
  sealed: boolean;
  offs: number[];
}

export class Engine {
  private salts = saltCache;
  readonly core: Core;
  readonly st: Storage;
  readonly clock: Clock;
  readonly cfg: Config;
  /** crash injection for tests: called at named points of a step; throwing there simulates a crash */
  hook: ((point: string) => void) | null = null;
  constructor(core: Core, st: Storage, clock: Clock, cfg: Config) {
    this.core = core;
    this.st = st;
    this.clock = clock;
    this.cfg = cfg;
  }

  private salt = async (day: number): Promise<string> => {
    let s = this.salts.get(day);
    if (!s) {
      const b = await this.st.getSalt(day, true);
      if (!b) throw new Error("no salt");
      s = hex(b);
      if (this.salts.size > 8) this.salts.clear();
      this.salts.set(day, s);
    }
    return s;
  };

  /** One tracker request -> one raw log row. Returns rejected for bots and unknown sites (still 202 to the client). */
  async ingest(f: Facts, tsUs = this.clock.nowUs()): Promise<{ site: string; day: number } | { rejected: string }> {
    const day = Math.floor(tsUs / DAY_US);
    const salt = await this.salt(day);
    let r;
    try {
      r = this.core.call(OP.ingest, { ...f, ts: tsUs, salt, sites: this.cfg.sites, keep: this.cfg.keepParams ?? null });
    } catch (e) {
      if (e instanceof CoreError) return { rejected: e.message };
      throw e;
    }
    await this.st.appendEvents([{ site: r.json.site, day: r.json.day, data: r.bufs[0] }]);
    return { site: r.json.site, day: r.json.day };
  }

  /** Many requests' facts at once (test mode bulk loading; same core path as ingest). */
  async ingestMany(items: (Facts & { ts: number })[]): Promise<number> {
    const recs: LogRecord[] = [];
    for (const it of items) {
      const day = Math.floor(it.ts / DAY_US);
      const salt = await this.salt(day);
      try {
        const r = this.core.call(OP.ingest, { ...it, salt, sites: this.cfg.sites, keep: this.cfg.keepParams ?? null });
        recs.push({ site: r.json.site, day: r.json.day, data: r.bufs[0] });
      } catch (e) {
        if (!(e instanceof CoreError)) throw e;
      }
    }
    if (recs.length) await this.st.appendEvents(recs);
    return recs.length;
  }

  async state(): Promise<Versioned<State>> {
    return (await this.st.getState()) ?? { version: 0, body: { v: 2, logPos: null, seq: 1, lastPartUs: 0, drainedUs: 0, work: [] } };
  }

  private prefix = 0;
  /** Physical chunks that lead every object: META and the rollup sections (from the core's layout). */
  rollupPrefix(): number {
    if (!this.prefix) {
      const info = this.core.call(OP.info, {}).json as { ncols: number; phys: number[] };
      while (this.prefix < info.phys.length && info.phys[this.prefix] >= info.ncols) this.prefix++;
    }
    return this.prefix;
  }

  private hit(point: string) {
    if (this.hook) this.hook(point);
  }

  private async putSegs(site: string, day: number, r: { json: any; bufs: Uint8Array[] }, segsJson: SegReply[], seq: number, rollupOnly = false): Promise<Seg[]> {
    const out: Seg[] = [];
    for (let i = 0; i < segsJson.length; i++) {
      const j = segsJson[i];
      const k = await objectKey(site, day, r.bufs[i]);
      await this.st.putObject(k, r.bufs[i]);
      this.hit("put");
      out.push({ k, len: j.len, offs: j.offs, level: j.level, lo: j.lo, hi: j.hi, tmin: j.tmin, tmax: j.tmax, n: j.n, visitors: j.visitors, sessions: j.sessions, sealed: j.sealed, seq, ...(rollupOnly ? { rollupOnly: true } : {}) });
    }
    return out;
  }

  /**
   * One bounded unit of compaction work: a one-shot v0.1 migration step, an L0 part (if N events or T
   * time are due), or one merge/split/seal step of a day. `now` overrides the clock (test replays).
   */
  async tick(nowUs = this.clock.nowUs()): Promise<StepStats> {
    const t0 = Date.now();
    const cm0 = this.core.coreMs;
    let s = await this.state();
    if (s.body.trash?.some(([, t]) => nowUs - t >= TRASH_GRACE_US)) s = await this.emptyTrash(s, nowUs);
    let r: StepStats;
    if (s.version === 0 && this.st.legacyManifest && (await this.st.legacyManifest())) r = await this.migrateStart(s);
    else if (s.body.work.some((w) => w.startsWith("legacy\u0000"))) r = await this.migrateDay(s);
    else {
      const pending = await this.st.logPending(s.body.logPos);
      if (pending >= this.cfg.partEvents || (pending > 0 && nowUs - s.body.lastPartUs >= this.cfg.partAgeUs)) r = await this.l0(s, nowUs);
      // an empty log means everything ingested before now (minus in-flight margin) is in segments
      else r = await this.dayStep(s, pending === 0 ? Math.max(s.body.drainedUs, nowUs - DRAIN_MARGIN_US) : s.body.drainedUs, nowUs);
    }
    r.coreMs = this.core.coreMs - cm0;
    r.wallMs = Date.now() - t0;
    return r;
  }

  /** Runs steps until there is nothing due (tests, `npm run` tools); the cron and lazy triggers call tick() once. */
  async compactAll(maxRuns = 10_000, nowUs?: number, force = false): Promise<StepStats[]> {
    const out: StepStats[] = [];
    for (let i = 0; i < maxRuns; i++) {
      const now = nowUs ?? this.clock.nowUs();
      let s = await this.tick(now);
      if (s.action === "idle" && force) {
        // drain the log regardless of N/T
        const st = await this.state();
        if ((await this.st.logPending(st.body.logPos)) > 0) s = await this.l0(st, now);
      }
      out.push(s);
      if (s.action === "idle") break;
    }
    return out;
  }

  private empty(action: StepStats["action"]): StepStats {
    return { action, inputs: 0, outputs: 0, events: 0, outEvents: 0, bytesIn: 0, bytesOut: 0, coreMs: 0, wallMs: 0, more: false };
  }

  /** L0: up to N log events -> one unsealed part per (site, day), appended to the day rows. */
  async l0(s: Versioned<State>, nowUs: number): Promise<StepStats> {
    const st = this.empty("l0");
    const { recs, pos } = await this.st.readLog(s.body.logPos, this.cfg.partEvents);
    st.events = recs.length;
    if (!recs.length) return { ...st, action: "idle" };
    const groups = new Map<string, LogRecord[]>();
    for (const r of recs) {
      const k = workKey(r.site, r.day);
      let g = groups.get(k);
      if (!g) groups.set(k, (g = []));
      g.push(r);
    }
    const next: State = structuredClone(s.body);
    next.logPos = pos;
    next.lastPartUs = nowUs;
    let tmax = 0;
    const rows: DayRow[] = [];
    for (const [k, g] of groups) {
      const { site, day } = fromWork(k);
      const r = this.core.call(OP.part, { site, day, codec: this.cfg.codec }, [frame(g.map((x) => x.data))]);
      const seg = (await this.putSegs(site, day, r, [r.json], next.seq++))[0];
      st.outputs++;
      st.outEvents += seg.n;
      st.bytesOut += seg.len;
      tmax = Math.max(tmax, seg.tmax);
      const row = (await this.st.getDay(site, day)) ?? { site, day, segs: [] };
      row.segs.push(seg);
      rows.push(row);
      if (!next.work.includes(k)) next.work.push(k);
    }
    const drained = recs.length < this.cfg.partEvents;
    next.drainedUs = Math.max(s.body.drainedUs, (drained ? nowUs : tmax) - DRAIN_MARGIN_US);
    this.hit("before-commit");
    if (!(await this.st.commit(s.version, next, rows))) return { ...st, action: "conflict", more: true };
    this.hit("after-commit");
    await this.st.trimLog(pos, nowUs);
    st.more = !drained;
    return st;
  }

  /** One merge/split/seal step on the first day in the work list that has one. */
  async dayStep(s: Versioned<State>, drainedUs: number, nowUs = this.clock.nowUs()): Promise<StepStats> {
    const work = [...s.body.work].sort((a, b) => fromWork(a).day - fromWork(b).day);
    const done: string[] = [];
    for (let i = 0; i < Math.min(work.length, 4); i++) {
      const { site, day } = fromWork(work[i]);
      const row = await this.st.getDay(site, day);
      const closed = drainedUs >= (day + 1) * DAY_US;
      const act = row ? planDay(row, closed, this.cfg) : null;
      if (!act) {
        if (closed || !row) done.push(work[i]);
        continue;
      }
      return await this.runAction(s, row!, act, done, drainedUs, nowUs);
    }
    if (done.length) {
      const next: State = { ...s.body, drainedUs, work: s.body.work.filter((w) => !done.includes(w)) };
      await this.st.commit(s.version, next, []);
      return { ...this.empty("idle"), more: work.length > done.length };
    }
    return this.empty("idle");
  }

  private async runAction(s: Versioned<State>, row: DayRow, act: Action, done: string[], drainedUs: number, now: number): Promise<StepStats> {
    const { site, day } = row;
    const st = this.empty(act.kind);
    st.site = site;
    st.day = day;
    const ins = act.inputs;
    const objs: Uint8Array[] = [];
    const k = act.kind === "rollup" ? this.rollupPrefix() : 0;
    for (const g of ins) {
      // a day rollup reads only each shard's meta + rollup chunks (one Range read: they lead the object)
      const o = await this.st.getObject(g.k, k ? [[g.offs[0], g.offs[k] - g.offs[0]]] : undefined);
      if (!o) throw new Error(`object ${g.k} missing`);
      if (k) for (let p = 0; p < k; p++) objs.push(o[0].subarray(g.offs[p] - g.offs[0], g.offs[p + 1] - g.offs[0]));
      else objs.push(o[0]);
      st.bytesIn += o[0].length;
      st.events += g.n;
    }
    st.inputs = ins.length;
    const level = Math.max(...ins.map((g) => g.level)) + (act.kind === "split" ? 0 : 1);
    const r = k
      ? this.core.call(OP.dayRollup, { site, day, codec: this.cfg.codec }, objs)
      : this.core.call(OP.merge, { site, day, level, seal: act.kind === "seal", ranges: act.ranges, codec: this.cfg.codec }, objs);
    const seq = Math.min(...ins.map((g) => g.seq));
    const outs = await this.putSegs(site, day, r, r.json.segs, seq, act.kind === "rollup");
    for (const o of outs) {
      st.outputs++;
      st.outEvents += o.n;
      st.bytesOut += o.len;
    }
    if (st.outEvents !== st.events) throw new Error(`${act.kind} lost events: ${st.events} in, ${st.outEvents} out`);
    // a new day rollup replaces the old one; the shards it summed stay
    const gone = new Set(act.kind === "rollup" ? row.segs.filter((g) => g.rollupOnly).map((g) => g.k) : ins.map((g) => g.k));
    const keep = row.segs.filter((g) => !gone.has(g.k));
    const segs = [...keep, ...outs].sort((a, b) => a.seq - b.seq || a.lo - b.lo);
    const live = new Set(segs.map((g) => g.k));
    const trash = [...(s.body.trash ?? []), ...[...gone].filter((k) => !live.has(k)).map((k) => [k, now] as [string, number])];
    const next: State = { ...s.body, drainedUs, work: s.body.work.filter((w) => !done.includes(w)), trash };
    this.hit("before-commit");
    if (!(await this.st.commit(s.version, next, [{ site, day, segs }]))) return { ...st, action: "conflict", more: true };
    this.hit("after-commit");
    st.more = true;
    return st;
  }

  // ---------------------------------------------------------------- pre-v0.5 data upgrade (one shot)

  /**
   * One-off upgrade of a day's stored events through the v0.5 URL hygiene (core op `rewrite`, which calls the
   * ingest's own path rule): every non-rollup segment of the day is decoded, each event's path is cleaned and
   * its host lowercased (visitor id, time and all other fields unchanged), optionally events whose `drop.dim`
   * equals `drop.value` are left out, and the day becomes one unsealed part (same seq and level) back on the
   * work list, so the compactor seals, splits and rolls it up as usual. A day the rule does not change is not
   * touched (idempotent). The log must be drained first (compactAll force): tail events are not rewritten.
   */
  async rewriteDay(site: string, day: number, o: RewriteOpts, nowUs = this.clock.nowUs()): Promise<RewriteDay> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const s = await this.state();
      const row = await this.st.getDay(site, day);
      const out: RewriteDay = { day, n: 0, changed: 0, dropped: 0, segsIn: 0, segsOut: 0, written: false };
      if (!row || row.legacy) return out;
      const shards = row.segs.filter((g) => !g.rollupOnly);
      out.segsIn = row.segs.length;
      if (!shards.length) return out;
      const recs: Uint8Array[] = [];
      for (const g of shards) {
        const obj = await this.st.getObject(g.k);
        if (!obj) throw new Error(`rewrite: object ${g.k} missing`);
        recs.push(this.core.call(OP.events, {}, [obj[0]]).bufs[0]);
      }
      const all = concat(recs);
      const r = this.core.call(OP.rewrite, { keep: this.cfg.keepParams ?? [], drop_dim: o.drop?.dim ?? null, drop_value: o.drop?.value ?? null }, [all]);
      Object.assign(out, { n: r.json.n, changed: r.json.changed, dropped: r.json.dropped });
      const want = shards.reduce((a, g) => a + g.n, 0);
      if (r.json.n !== want) throw new Error(`rewrite: day ${day} decoded ${r.json.n} events, manifest says ${want}`);
      if ((!out.changed && !out.dropped) || o.dry) return out;
      const segs: Seg[] = [];
      if (r.json.n > r.json.dropped) {
        const level = Math.max(...shards.map((g) => g.level));
        const seq = Math.min(...shards.map((g) => g.seq));
        const p = this.core.call(OP.part, { site, day, level, codec: this.cfg.codec }, [r.bufs[0]]);
        segs.push(...(await this.putSegs(site, day, p, [p.json], seq)));
        if (segs[0].n !== r.json.n - r.json.dropped) throw new Error(`rewrite: day ${day} lost events`);
      }
      out.segsOut = segs.length;
      const live = new Set(segs.map((g) => g.k));
      const k = workKey(site, day);
      const next: State = {
        ...s.body,
        work: s.body.work.includes(k) || !segs.length ? s.body.work : [...s.body.work, k],
        trash: [...(s.body.trash ?? []), ...row.segs.filter((g) => !live.has(g.k)).map((g) => [g.k, nowUs] as [string, number])],
      };
      this.hit("before-commit");
      if (await this.st.commit(s.version, next, [{ site, day, segs }])) {
        this.hit("after-commit");
        out.written = true;
        return out;
      }
    }
    throw new Error(`rewrite: day ${day}: manifest conflicts`);
  }

  /** The whole site: drain the log, rewrite every stored day (drop only on `drop.days`), then compact. */
  async rewriteSite(site: string, o: RewriteOpts & { dropDays?: number[] }, nowUs = this.clock.nowUs()) {
    // the log drained first, so every stored event is in a part (a dry run only reads: it sees the parts as they are)
    const pre = o.dry ? [] : await this.compactAll(10_000, nowUs, true);
    const days: RewriteDay[] = [];
    for (const row of await this.st.getDays(site, -1e9, 1e9)) {
      const drop = o.drop && (!o.dropDays || o.dropDays.includes(row.day)) ? o.drop : undefined;
      days.push(await this.rewriteDay(site, row.day, { dry: o.dry, drop }, nowUs));
    }
    const post = o.dry ? [] : await this.compactAll(10_000, nowUs, true);
    const sum = (f: keyof RewriteDay) => days.reduce((a, d) => a + (d[f] as number), 0);
    return { site, dry: !!o.dry, days: days.filter((d) => d.changed || d.dropped), events: sum("n"), changed: sum("changed"), dropped: sum("dropped"), daysWritten: days.filter((d) => d.written).length, compactRuns: { before: pre.length, after: post.length } };
  }

  // ---------------------------------------------------------------- v0.1 migration (one shot)

  /** Creates the v0.2 state from the v0.1 manifest: same log position, one legacy row per day. */
  private async migrateStart(s: Versioned<State>): Promise<StepStats> {
    const lm = (await this.st.legacyManifest!())!;
    const rows: DayRow[] = [];
    const work: string[] = [];
    for (const [site, { days }] of Object.entries(lm.sites)) {
      for (const [d, e] of Object.entries(days)) {
        rows.push({ site, day: +d, segs: [], legacy: e });
        work.push("legacy\u0000" + workKey(site, +d));
      }
    }
    const next: State = { ...s.body, logPos: lm.logPos, work };
    if (!(await this.st.commit(0, next, rows))) return { ...this.empty("conflict"), more: true };
    return { ...this.empty("migrate"), outputs: rows.length, more: true };
  }

  /** Converts one v0.1 day (HBD1 blob in D1) into sealed HBD2 shards in R2. */
  private async migrateDay(s: Versioned<State>): Promise<StepStats> {
    const w = s.body.work.find((x) => x.startsWith("legacy\u0000"))!;
    const { site, day } = fromWork(w.slice(7));
    const st = { ...this.empty("migrate"), site, day };
    const row = await this.st.getDay(site, day);
    const next: State = { ...s.body, work: s.body.work.filter((x) => x !== w) };
    if (!row?.legacy) {
      await this.st.commit(s.version, next, []);
      return { ...st, more: true };
    }
    const blob = await this.st.getLegacyBlob!(row.legacy.blob);
    if (!blob) throw new Error(`legacy blob ${row.legacy.blob} missing`);
    const S = Math.max(1, Math.ceil(row.legacy.n / this.cfg.mergeEvents));
    const r = this.core.call(OP.merge, { site, day, level: 2, seal: true, ranges: shardRanges(S), codec: this.cfg.codec }, [blob]);
    const outs = await this.putSegs(site, day, r, r.json.segs, 0);
    st.inputs = 1;
    st.events = row.legacy.n;
    st.outputs = outs.length;
    st.outEvents = outs.reduce((a, g) => a + g.n, 0);
    st.bytesIn = blob.length;
    st.bytesOut = outs.reduce((a, g) => a + g.len, 0);
    if (st.outEvents !== st.events) throw new Error("migration lost events");
    const segs = [...outs, ...row.segs].sort((a, b) => a.seq - b.seq || a.lo - b.lo);
    if (!next.work.includes(workKey(site, day))) next.work.push(workKey(site, day));
    if (!(await this.st.commit(s.version, next, [{ site, day, segs }]))) return { ...st, action: "conflict", more: true };
    await this.st.deleteLegacyBlobs?.([row.legacy.blob, row.legacy.rollup]);
    return { ...st, more: true };
  }

  // ---------------------------------------------------------------- maintenance

  /** Deletes trashed objects past the grace period (unless a later commit made the same key live again). */
  private async emptyTrash(s: Versioned<State>, nowUs: number): Promise<Versioned<State>> {
    const due = s.body.trash!.filter(([, t]) => nowUs - t >= TRASH_GRACE_US).map(([k]) => k);
    const live = new Set<string>();
    for (const w of new Set(due.map((k) => k.slice(0, k.lastIndexOf("/"))))) {
      const i = w.lastIndexOf("/");
      const row = await this.st.getDay(decodeURIComponent(w.slice(0, i)), +w.slice(i + 1));
      for (const g of row?.segs ?? []) live.add(g.k);
    }
    await this.st.deleteObjects(due.filter((k) => !live.has(k)));
    const gone = new Set(due);
    const next: State = { ...s.body, trash: s.body.trash!.filter(([k]) => !gone.has(k)) };
    // a lost race only means the keys are deleted again later (a no-op)
    return (await this.st.commit(s.version, next, [])) ? { version: s.version + 1, body: next } : await this.state();
  }

  /** Deletes objects of a site that no day row references and that are older than an hour (left by crashes or lost CAS races). */
  async gc(site: string, nowMs = Date.now()): Promise<number> {
    const rows = await this.st.getDays(site, -1e9, 1e9);
    const live = new Set(rows.flatMap((r) => r.segs.map((g) => g.k)));
    for (const [k] of (await this.state()).body.trash ?? []) live.add(k); // trashed: still readable until the grace ends
    const objs = await this.st.listObjects(encodeURIComponent(site) + "/");
    const dead = objs.filter((o) => !live.has(o.key) && nowMs - o.uploadedMs > 3_600_000).map((o) => o.key);
    await this.st.deleteObjects(dead);
    return dead.length;
  }

  /**
   * Cron housekeeping: salts past their grace, and once a day a sweep over all day rows that re-queues
   * days with pending work the work list lost (e.g. day rollups for days sealed by an older version)
   * and a GC of unreferenced objects.
   */
  async maintenance(force = false): Promise<{ gc?: number; requeued?: number }> {
    const now = this.clock.nowUs();
    const s = await this.state();
    let out: { gc?: number; requeued?: number } = {};
    if (s.version > 0 && (force || now - (s.body.lastGcUs ?? 0) >= GC_EVERY_US)) {
      const rows = await this.st.getDays(null, -1e9, 1e9);
      const add = rows
        .filter((r) => !s.body.work.includes(workKey(r.site, r.day)) && planDay(r, s.body.drainedUs >= (r.day + 1) * DAY_US, this.cfg))
        .map((r) => workKey(r.site, r.day));
      const next: State = { ...s.body, lastGcUs: now, work: [...s.body.work, ...add] };
      if (await this.st.commit(s.version, next, [])) {
        let n = 0;
        for (const site of new Set(rows.map((r) => r.site))) n += await this.gc(site, Math.floor(now / 1000));
        await this.st.maintain?.(rows);
        out = { gc: n, requeued: add.length };
      }
    }
    if (this.cfg.testMode) return out; // test data lives in the past; its salts must survive
    await this.st.dropSaltsBefore(Math.floor(now / DAY_US) - this.cfg.saltGraceDays);
    return out;
  }
}

export interface Action {
  kind: "merge" | "split" | "seal" | "rollup";
  inputs: Seg[];
  ranges: [number, number][];
}

export function shardRanges(S: number): [number, number][] {
  return Array.from({ length: S }, (_, j) => [Math.floor((j * FULL_HI) / S), Math.floor(((j + 1) * FULL_HI) / S)] as [number, number]);
}

/** The next step for one day, or null. Pure: the scheduler's whole policy (tests drive it directly). */
export function planDay(row: DayRow, closed: boolean, cfg: Pick<Config, "mergeEvents" | "mergeFanout">): Action | null {
  if (row.legacy) return null;
  const segs = row.segs.filter((g) => !g.rollupOnly).sort((a, b) => a.seq - b.seq);
  if (!segs.length) return null;
  const M = cfg.mergeEvents;
  if (closed) {
    if (segs.every((g) => g.sealed)) {
      // disjoint sealed shards: sum their rollups into one day rollup (the dashboard then reads one
      // rollup per day instead of one per shard); rebuilt when late events re-sealed the shards
      if (segs.length > 1 && !currentDayRollup(row)) return { kind: "rollup", inputs: segs, ranges: [] };
      return null;
    }
    const total = segs.reduce((a, g) => a + g.n, 0);
    const S = Math.max(1, Math.ceil(total / M));
    // many small parts: merge them before splitting (one split per part would cost a run each)
    if (S > 1) {
      const m = smallRun(segs, M, 2);
      if (m) return m;
    }
    const ranges = shardRanges(S);
    const over = (g: Seg) => ranges.filter(([lo, hi]) => lo < g.hi && g.lo < hi);
    // 1. split a segment that spans several shard ranges (largest first: it unblocks the most)
    const wide = segs.filter((g) => over(g).length > 1).sort((a, b) => b.n - a.n)[0];
    if (wide) return { kind: "split", inputs: [wide], ranges: over(wide).map(([lo, hi]) => [Math.max(lo, wide.lo), Math.min(hi, wide.hi)]) };
    // 2. merge each range into one sealed shard
    for (const [lo, hi] of ranges) {
      const mine = segs.filter((g) => g.lo >= lo && g.hi <= hi);
      if (mine.length > 1 || (mine.length === 1 && !mine[0].sealed)) return { kind: "seal", inputs: mine, ranges: [[lo, hi]] };
    }
    return null;
  }
  return smallRun(segs, M, cfg.mergeFanout);
}

/** The day rollup of a row, if it still sums exactly the row's shards (all sealed, same event count). */
export function currentDayRollup(row: DayRow): Seg | null {
  const r = row.segs.find((g) => g.rollupOnly);
  if (!r) return null;
  const shards = row.segs.filter((g) => !g.rollupOnly);
  if (shards.length < 2 || !shards.every((g) => g.sealed)) return null;
  return shards.reduce((a, g) => a + g.n, 0) === r.n ? r : null;
}

/** The oldest run (contiguous in log order) of at least `fanout` small full-range parts, up to M events. */
function smallRun(segs: Seg[], M: number, fanout: number): Action | null {
  let run: Seg[] = [];
  let sum = 0;
  for (const g of segs) {
    const small = !g.sealed && g.lo === 0 && g.hi === FULL_HI && g.n < M / 2;
    if (small && sum + g.n <= M) {
      run.push(g);
      sum += g.n;
      continue;
    }
    if (run.length >= fanout) break;
    run = small ? [g] : [];
    sum = small ? g.n : 0;
  }
  if (run.length >= fanout) return { kind: "merge", inputs: run, ranges: [[0, FULL_HI]] };
  return null;
}

// ---------------------------------------------------------------- queries

export interface Query {
  id?: string;
  site: string;
  from: number;
  to: number;
  tz?: string;
  filters?: { dim: string; op: string; values: string[] }[];
  group_by?: string;
  metrics?: number;
  order_by?: string;
  limit?: number;
}

export interface QueryStats {
  coreMs: number;
  bytes: number; // stored chunk bytes read (and filter-set block bytes)
  fetches: number; // range reads
  fxBlocks: number; // filter-set blocks used
  fxBytes: number;
  fxDays: number;
  chunks: number;
  rollupDays: number;
  scanDays: number;
  mergeDays: number;
}

/**
 * Read side of the core, usable by any host that can read the manifest, chunks and the log tail: the
 * Worker (from D1/R2) and the browser (over HTTP, with immutable chunks cached).
 */
export interface ReadSource {
  days(site: string, from: number, to: number): Promise<{ rows: DayRow[]; logPos: LogPos }>;
  tail(site: string, since: LogPos): Promise<LogRecord[]>;
  /** stored bytes of these physical chunks of a segment, in the order given */
  chunks(seg: Seg, phys: number[]): Promise<Uint8Array[]>;
  /** many segments' chunks at once (one network round trip in the browser) */
  chunksMany?(reqs: { seg: Seg; phys: number[] }[]): Promise<Uint8Array[][]>;
  /** filter-set blocks (src/core/fx.ts); without it, filtered days are scanned from columns */
  fx?(site: string, items: FxItem[]): Promise<Uint8Array[]>;
  /** fx also answers open days (parts + tail); needs log record ids */
  fxOpen?: boolean;
  /** range reads made so far (stats) */
  reads?: number;
}

/** Physical chunks -> byte runs to read: neighbours (gap <= maxGap bytes) share one Range read. */
export function coalesce(offs: number[], phys: number[], maxGap = 2048): { start: number; end: number; ids: number[] }[] {
  const ids = [...phys].sort((a, b) => a - b);
  const runs: { start: number; end: number; ids: number[] }[] = [];
  for (const p of ids) {
    const [s, e] = [offs[p], offs[p + 1]];
    const last = runs[runs.length - 1];
    if (last && s - last.end <= maxGap) {
      last.end = Math.max(last.end, e);
      last.ids.push(p);
    } else runs.push({ start: s, end: e, ids: [p] });
  }
  return runs;
}

/** Slices the chunks of `phys` (any order) out of coalesced run bytes. */
export function sliceRuns(offs: number[], phys: number[], runs: { start: number; ids: number[] }[], bytes: Uint8Array[]): Uint8Array[] {
  const at = new Map<number, Uint8Array>();
  runs.forEach((r, i) => {
    for (const p of r.ids) at.set(p, bytes[i].subarray(offs[p] - r.start, offs[p + 1] - r.start));
  });
  return phys.map((p) => at.get(p)!);
}

/** A ReadSource over a Storage; with a core it also computes filter-set blocks locally (Node, Worker). */
export function storageSource(st: Storage, core?: Core, codec = 1): ReadSource {
  let last: { logPos: LogPos; tail: LogRecord[] } | null = null;
  const src: ReadSource = {
    reads: 0,
    async days(site, from, to) {
      const s = await st.snapshot(site, from, to);
      last = { logPos: s.state?.body.logPos ?? null, tail: s.tail };
      return { rows: s.rows, logPos: last.logPos };
    },
    async tail(site, since) {
      if (last && last.logPos === since) return last.tail.filter((r) => r.site === site);
      return (await st.snapshot(site, 0, -1)).tail; // only after days() of another snapshot
    },
    async chunks(seg, phys) {
      const runs = coalesce(seg.offs, phys);
      const got = await st.getObject(seg.k, runs.map((r) => [r.start, r.end - r.start] as [number, number]));
      if (!got) throw new Error(`object ${seg.k} missing`);
      src.reads! += runs.length;
      return sliceRuns(seg.offs, phys, runs, got);
    },
  };
  if (core) {
    src.fxOpen = true;
    src.fx = async (site, items) => {
      const { fxBlocks } = await import("./fx.ts");
      const r = st.fxCompute ? await st.fxCompute(site, items) : await fxBlocks(core, st, site, items, codec);
      if (!r) throw Object.assign(new Error("fx: a segment is gone"), { status: 404 });
      return r;
    };
  }
  return src;
}

/**
 * Runs queries for one site: plan in the core, fetch exactly the chunks the plan asks for, execute in
 * the core. `window`: drop segments outside the queries' time range (exact for visitors, pageviews and
 * events; not for session metrics, whose sessions may reach outside it). Realtime uses it.
 */
export async function runQueries(core: Core, src: ReadSource, qs: Query[], opts: { useRollups?: boolean; window?: boolean; fx?: boolean; fxOpen?: boolean; fxPrefer?: boolean; rows?: { rows: DayRow[]; logPos: LogPos }; tail?: LogRecord[] } = {}) {
  const st: QueryStats = { coreMs: 0, bytes: 0, fetches: 0, fxBlocks: 0, fxBytes: 0, fxDays: 0, chunks: 0, rollupDays: 0, scanDays: 0, mergeDays: 0 };
  if (qs.length === 0) return { results: [], stats: st };
  const site = qs[0].site;
  if (qs.some((q) => q.site !== site)) throw new Error("one site per call");
  const cm0 = core.coreMs;
  const r0 = src.reads ?? 0;
  const from = Math.min(...qs.map((q) => q.from));
  const to = Math.max(...qs.map((q) => q.to));
  const d0 = Math.floor(from / DAY_US);
  const d1 = Math.floor((Math.max(to, from + 1) - 1) / DAY_US);
  const m = opts.rows ?? (await src.days(site, d0, d1));
  const byDay = new Map<number, Seg[]>();
  for (const r of m.rows) {
    if (r.site !== site || r.day < d0 || r.day > d1) continue;
    const dr = currentDayRollup(r);
    let segs = r.segs.filter((g) => !g.rollupOnly || g === dr).sort((a, b) => a.seq - b.seq || a.lo - b.lo);
    if (opts.window) segs = segs.filter((g) => !g.rollupOnly && g.tmax >= from && g.tmin < to); // the day rollup stands for all shards
    if (segs.length) byDay.set(r.day, segs);
  }
  const tail = opts.tail ?? (await src.tail(site, m.logPos));
  const tailByDay = new Map<number, Uint8Array[]>();
  let upTo: number | null = null;
  for (const r of tail) {
    if (r.id !== undefined) upTo = Math.max(upTo ?? 0, r.id);
    if (r.site !== site) continue;
    let g = tailByDay.get(r.day);
    if (!g) tailByDay.set(r.day, (g = []));
    g.push(r.data);
  }
  const queries = qs.map((q) => ({ ...q, spans: tzSpans(q.tz, q.from, q.to) }));
  const all = [...new Set<number>([...byDay.keys(), ...tailByDay.keys()])].sort((a, b) => a - b);
  const days = all.map((d) => ({ day: d, tail: tailByDay.has(d), segs: (byDay.get(d) ?? []).map((g) => (g.rollupOnly ? { sealed: true, rollup_only: true } : { sealed: g.sealed })) }));
  const useRollups = opts.useRollups ?? true;
  const fxOn = !!src.fx && opts.fx !== false && !opts.window;
  const fxOpen = fxOn && !!src.fxOpen && opts.fxOpen !== false;
  // blocks before rollups too (a host that caches blocks: the DO); needs fxOpen
  const fxPrefer = fxOpen && !!opts.fxPrefer;
  const plan = core.call(OP.plan, { queries, days, use_rollups: useRollups, fx: fxOn, fx_open: fxOpen, fx_prefer: fxPrefer }).json.days as { day: number; tail: boolean; segs: { sealed: boolean; rollup_only?: boolean; chunks: number[] }[]; fx: { filters: any[]; k: number; open?: boolean }[] }[];
  // filter-set blocks of every day, in one request
  const fxItems: FxItem[] = [];
  for (const p of plan)
    for (const f of p.fx ?? [])
      fxItems.push({ day: p.day, segs: (byDay.get(p.day) ?? []).filter((g) => !g.rollupOnly), filters: f.filters, k: f.k, open: f.open ? { tail: tailByDay.get(p.day) ?? [], logPos: m.logPos, upTo } : undefined });
  const fxP = fxItems.length ? src.fx!(site, fxItems) : Promise.resolve([] as Uint8Array[]);
  // chunks of every day: one batch when the source can, else per segment
  const reqs: { seg: Seg; phys: number[] }[] = [];
  for (const p of plan) {
    const segs = byDay.get(p.day) ?? [];
    p.segs.forEach((ps, i) => { if (ps.chunks.length) reqs.push({ seg: segs[i], phys: ps.chunks }); });
  }
  const got = src.chunksMany ? await src.chunksMany(reqs) : await Promise.all(reqs.map((x) => src.chunks(x.seg, x.phys)));
  for (const g of got) for (const b of g) st.bytes += b.length;
  st.chunks += got.reduce((a, g) => a + g.length, 0);
  const blocks = await fxP;
  for (const b of blocks) { st.fxBytes += b.length; st.bytes += b.length; }
  st.fxBlocks = blocks.length;
  let gi = 0, fi = 0;
  const parts = plan.map((p) => {
    const out: Uint8Array[] = [];
    for (const ps of p.segs) if (ps.chunks.length) out.push(...got[gi++]);
    if (p.tail) out.push(frame(tailByDay.get(p.day) ?? []));
    for (let i = 0; i < (p.fx ?? []).length; i++) out.push(blocks[fi++]);
    return out;
  });
  const r = core.call(OP.execute, { queries, days: plan, use_rollups: useRollups, fx: fxOn, fx_open: fxOpen, fx_prefer: fxPrefer }, parts.flat());
  st.coreMs = core.coreMs - cm0;
  st.fetches = (src.reads ?? 0) - r0;
  const results = (r.json.results as any[]).map((x, i) => ({ id: qs[i].id, rows: x.rows, stats: x.stats }));
  for (const x of results) {
    st.fxDays += x.stats.fx_days ?? 0;
    st.rollupDays += x.stats.rollup_days;
    st.scanDays += x.stats.scan_days;
    st.mergeDays += x.stats.merge_days;
  }
  return { results, stats: st };
}

export interface RewriteOpts {
  dry?: boolean; // report only
  drop?: { dim: string; value: string }; // leave out events whose dimension equals the value (test hits)
}
export interface RewriteDay { day: number; n: number; changed: number; dropped: number; segsIn: number; segsOut: number; written: boolean }

function concat(bs: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(bs.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const b of bs) { out.set(b, o); o += b.length; }
  return out;
}
