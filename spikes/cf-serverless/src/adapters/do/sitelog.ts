// The per-site log Durable Object's logic, independent of workerd (Node tests run it over node:sqlite).
//
// Ingest = group commit. An event that arrives when the last flush is at least W ms old is written at
// once (leading edge: one row written, the request returns in a few ms). An event that arrives sooner
// joins a batch that is flushed at lastFlush + W, and its request waits for that flush. So:
//   - every acknowledged event is durable (the WAL write precedes the reply; workerd's output gate
//     also holds the reply until the write is confirmed);
//   - rows written for ingest <= 86,400,000 / W per day, whatever the traffic;
//   - the DO is billed for duration only while requests wait. There is no timer or alarm between
//     requests: with nothing pending the object is hibernatable, which Cloudflare does not bill.
// Compaction runs from the DO alarm, one bounded Engine.tick per alarm (N-or-T parts, merges, seals,
// day rollups, trash, daily GC); the alarm is set only when there is work and only when its time
// changes (each setAlarm is a billed row write).
//
// Test mode ("virtual time"): bulk() replays events on their own clock in one call. Flushes, alarms and
// hibernation happen at the virtual instants the real object would see, the SQL runs for real (so the
// rows-read/written counters are the runtime's), and the billed duration is accounted from the request
// lifetimes the policy implies (see Acct).
import { planOverview, planList, realtimeOf, configOf, combinedEtag, localDate, localMidnight, addDays, type V1Req } from "../../core/v1.ts";
import { exportEvents, eventJson, decodeEvent } from "../../core/export.ts";
import { rawSnapshot, rawEvents, rawFile, type RawFormat } from "../../core/raw.ts";
import { Core, OP, CoreError } from "../../core/wasm.ts";
import { Engine, type Facts, type StepStats, type RewriteOpts } from "../../core/engine.ts";
import type { Config, LogRecord, State } from "../../core/interfaces.ts";
import { DAY_US } from "../../core/interfaces.ts";
import { TRASH_GRACE_US } from "../../core/engine.ts";
import { DoStorage, newMeter, DROP_SLOT_US, type Sql, type DoStorageOptions } from "./storage.ts";
import { serveQueries, type ServeOpts, type ServeReply } from "../../core/serve.ts";
import type { Query } from "../../core/engine.ts";
import { NoteStore } from "./notes.ts";
import type { Audience } from "../../core/notes.ts";

/** bot hits the Worker dropped: [15-minute slot (UTC), reason, count] (src/adapters/cloudflare/bots.ts) */
export type Drop = [slot: number, reason: string, n: number];
/** the drop counters kept in memory: the last 40 days (any period the dashboard asks for) */
const DROP_MEM_SLOTS = 40 * 96;
/** dimensions whose keys are paths: their rows carry the page title when one is known */
const PATH_DIMS = new Set(["path", "entry_page", "exit_page"]);

export const HIBERNATE_IDLE_MS = 10_000; // lifecycle doc: hibernatable objects are hibernated after 10 s idle

export interface SiteLogHost {
  nowMs(): number;
  /** real mode: ctx.storage.setAlarm; not called in virtual mode */
  setAlarm(ms: number): void;
  /** real mode: setTimeout for the batch flush */
  timer(ms: number, fn: () => void): void;
}

export interface SiteLogOptions {
  flushMs: number; // W: at most one group commit per W ms
  stepGapMs: number; // continuation alarm after a step that left more work
  virtual: boolean;
}

/** What the runtime bills, counted by the object itself. */
export interface Acct {
  requests: number; // billed DO requests: ingest + read sessions + owner calls + alarm invocations
  ingest_requests: number;
  read_requests: number;
  other_requests: number;
  alarms: number;
  set_alarms: number; // each = 1 row written (billed by Cloudflare, not visible in SQL cursors)
  flushes: number;
  immediate_flushes: number;
  flushed_events: number;
  max_batch: number;
  wakes: number; // constructor runs after hibernation (virtual: idle >= 10 s with nothing pending)
  steps: Record<string, number>;
  alarm_wall_ms: number;
  alarm_core_ms_max: number;
  alarm_core_ms: number[];
  rejected: number;
  acked: number; // events whose request got ok (durable)
  lost: number; // events whose flush failed or whose object restarted before the flush (request failed)
  fx_core_ms: number; // core time spent on filter-set blocks (POST /api/fx)
  query_requests: number; // POST /api/query and /api/realtime answered in the object
  query_core_ms: number;
  query_wall_ms: number;
  query_wall_ms_max: number;
}

export const newAcct = (): Acct => ({
  requests: 0, ingest_requests: 0, read_requests: 0, other_requests: 0, alarms: 0, set_alarms: 0, flushes: 0, immediate_flushes: 0,
  flushed_events: 0, max_batch: 0, wakes: 0, steps: {}, alarm_wall_ms: 0, alarm_core_ms_max: 0, alarm_core_ms: [], rejected: 0, acked: 0, lost: 0, fx_core_ms: 0, query_requests: 0, query_core_ms: 0, query_wall_ms: 0, query_wall_ms_max: 0,
});

interface Pending {
  recs: LogRecord[];
  waiters: { res: () => void; rej: (e: unknown) => void }[];
  firstMs: number;
  at: number;
}

const coreNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export class SiteLog {
  readonly core: Core;
  readonly st: DoStorage;
  readonly eng: Engine;
  readonly cfg: Config;
  readonly o: SiteLogOptions;
  readonly host: SiteLogHost;
  readonly site: string;
  acct: Acct = newAcct();
  /** billed-duration intervals [start, end] in ms (union taken in stats) */
  iv: number[] = [];
  private pending: Pending | null = null;
  private lastFlush = -Infinity;
  private lastActiveEnd = -Infinity;
  alarmAt: number | null = null; // null: none set (or unknown before loadAlarm in real mode)
  private salts = new Map<number, string>();
  private state: State | null = null;
  private lastStep: StepStats | null = null;
  /** crash injection (tests): called at named points; throwing there kills the request */
  hook: ((point: string) => void) | null = null;
  vnow = 0; // virtual clock (ms)
  paused = false; // test mode: alarms skip compaction

  constructor(core: Core, sql: Sql, site: string, cfg: Config, so: DoStorageOptions, o: SiteLogOptions, host: SiteLogHost) {
    this.core = core;
    this.site = site;
    this.cfg = cfg;
    this.o = o;
    this.host = host;
    this.st = new DoStorage(sql, site, so);
    this.st.init();
    const clock = { nowUs: () => this.now() * 1000 };
    this.eng = new Engine(core, this.st, clock, cfg);
  }

  now(): number {
    return this.o.virtual ? this.vnow : this.host.nowMs();
  }

  /** What hibernation or a restart drops: every in-memory cache (the next request reloads them). */
  wake() {
    this.acct.wakes++;
    this.st.dropCache();
    this.salts.clear();
    this.state = null;
    this.titles = null;
    this.drops = null;
    this.notesStore?.reset();
  }

  // ---------------------------------------------------------------- annotations (N4, src/adapters/do/notes.ts)
  private notesStore: NoteStore | null = null;
  get notes(): NoteStore {
    return (this.notesStore ??= new NoteStore(this.st.sql));
  }

  // ---------------------------------------------------------------- side tables (titles, bot drops)
  // Kept in memory (loaded once per wake) and written with the next group commit: a title only when it
  // changes, drop counters as one upsert per (slot, reason) per flush.
  private titles: { map: Map<string, string>; ver: number } | null = null;
  private drops: Map<string, number> | null = null;
  private sideTitles: [string, string, number][] = [];
  private sideDrops = new Map<string, number>();

  private titleMap() {
    return (this.titles ??= this.st.loadTitles());
  }
  /** the titles version (0: none stored): part of the v1 etag, so a changed title is not answered `same` */
  titlesVer(): number {
    return this.titleMap().ver;
  }
  private noteTitle(path: string, title: string) {
    const t = this.titleMap();
    if (t.map.get(path) === title) return;
    t.map.set(path, title);
    this.sideTitles.push([path, title, ++t.ver]);
  }
  private dropFrom = 0;
  private dropMem() {
    if (this.drops) return this.drops;
    const { from, m } = this.st.loadDrops(DROP_MEM_SLOTS);
    this.dropFrom = from;
    return (this.drops = m);
  }
  /** counters from the Worker: written with the next flush (or now, see dropsNow) */
  addDrops(ds: Drop[]) {
    const mem = this.dropMem();
    for (const [slot, reason, n] of ds) {
      if (!Number.isInteger(slot) || typeof reason !== "string" || reason.length > 16 || !Number.isInteger(n) || n <= 0) continue;
      const k = slot + "|" + reason;
      this.sideDrops.set(k, (this.sideDrops.get(k) ?? 0) + n);
      if (slot >= this.dropFrom) mem.set(k, (mem.get(k) ?? 0) + n); // older slots are read from SQLite once written
    }
  }
  /** a Worker isolate's batch with no event to ride on: one DO request, one row per (slot, reason) */
  dropsNow(ds: Drop[]) {
    this.acct.requests++;
    this.acct.other_requests++;
    this.addDrops(ds);
    this.writeSide();
  }
  private writeSide() {
    if (!this.sideTitles.length && !this.sideDrops.size) return;
    const t = this.sideTitles, d = this.sideDrops;
    this.sideTitles = [];
    this.sideDrops = new Map();
    try {
      this.st.writeSide(t, d);
    } catch (e) {
      this.titles = null; // memory may hold titles that were not written: reload on the next use
      this.drops = null;
      throw e;
    }
  }
  /** bot hits dropped in [fromUs, toUs), by reason, plus total */
  droppedIn(fromUs: number, toUs: number): Record<string, number> {
    const a = Math.floor(fromUs / DROP_SLOT_US), b = Math.ceil(toUs / DROP_SLOT_US);
    const out: Record<string, number> = { total: 0 };
    const mem = this.dropMem();
    // older than the in-memory window (or before it, on a replayed clock): SQLite. Rows written since the load
    // are both in memory and in SQLite, so the SQL part stops where the window starts.
    if (a < this.dropFrom) for (const r of this.st.sumDrops(a, Math.min(b, this.dropFrom))) {
      out[r.reason] = (out[r.reason] ?? 0) + r.n;
      out.total += r.n;
    }
    for (const [k, n] of mem) {
      const i = k.indexOf("|"), s = +k.slice(0, i);
      if (s < a || s >= b) continue;
      const r = k.slice(i + 1);
      out[r] = (out[r] ?? 0) + n;
      out.total += n;
    }
    return out;
  }
  private titledRt<T extends { pages: { key: string }[] }>(rt: T): T {
    return { ...rt, pages: this.titled("path", rt.pages) };
  }
  /** path rows get their page title (when one is known) */
  private titled<T extends { key: string }>(dim: string, rows: T[]): (T & { title?: string })[] {
    if (!PATH_DIMS.has(dim)) return rows;
    const m = this.titleMap().map;
    if (!m.size) return rows;
    return rows.map((r) => {
      const t = m.get(r.key);
      return t === undefined ? r : { ...r, title: t };
    });
  }

  private addActive(a: number, b: number) {
    this.iv.push(a, b);
    this.asleep = false;
    if (b > this.lastActiveEnd) this.lastActiveEnd = b;
  }

  /**
   * Billed duration so far: the union of request/alarm lifetimes, in ms. In virtual mode a lifetime ends
   * at its flush (or step) instant; g adds a fixed per-request cost (processing + the storage write
   * confirmation the output gate waits for), which a local run cannot measure for Cloudflare.
   */
  activeMs(g = 0): number {
    const p: [number, number][] = [];
    for (let i = 0; i < this.iv.length; i += 2) p.push([this.iv[i], this.iv[i + 1] + g]);
    p.sort((x, y) => x[0] - y[0]);
    let tot = 0, s = -Infinity, e = -Infinity;
    for (const [a, b] of p) {
      if (a > e) {
        if (e > s) tot += e - s;
        s = a;
        e = b;
      } else if (b > e) e = b;
    }
    if (e > s) tot += e - s;
    return tot;
  }

  private async salt(day: number): Promise<string> {
    let s = this.salts.get(day);
    if (!s) {
      const b = await this.st.getSalt(day, true);
      s = Array.from(b!, (x) => x.toString(16).padStart(2, "0")).join("");
      if (this.salts.size > 4) this.salts.clear();
      this.salts.set(day, s);
    }
    return s;
  }

  private async getState(): Promise<State> {
    if (!this.state) this.state = (await this.eng.state()).body;
    return this.state;
  }

  // ---------------------------------------------------------------- ingest (group commit)

  /** Parses one request in the core; the record is not yet durable. */
  private async parse(f: Facts, tsUs: number): Promise<LogRecord | { rejected: string }> {
    const day = Math.floor(tsUs / DAY_US);
    const salt = await this.salt(day);
    try {
      const r = this.core.call(OP.ingest, { ...f, ts: tsUs, salt, sites: this.cfg.sites, keep: this.cfg.keepParams ?? null });
      if (typeof r.json.title === "string") this.noteTitle(r.json.path, r.json.title);
      return { site: r.json.site, day: r.json.day, data: r.bufs[0] };
    } catch (e) {
      if (e instanceof CoreError) return { rejected: e.message };
      throw e;
    }
  }

  /**
   * Adds a record to the group commit. Leading edge: flushed now when the last flush is >= W old.
   * Otherwise it joins the batch flushed at lastFlush + W; the promise resolves when it is durable.
   */
  private submit(rec: LogRecord, t: number): { immediate: boolean; durable: Promise<void> } {
    if (!this.pending && t - this.lastFlush >= this.o.flushMs) {
      this.flush([rec], t);
      this.acct.immediate_flushes++;
      return { immediate: true, durable: Promise.resolve() };
    }
    if (!this.pending) {
      this.pending = { recs: [], waiters: [], firstMs: t, at: this.lastFlush + this.o.flushMs };
      if (!this.o.virtual) {
        const p = this.pending;
        this.host.timer(Math.max(0, p.at - t), () => this.advance(Math.max(this.now(), p.at)));
      }
    }
    const p = this.pending;
    p.recs.push(rec);
    return { immediate: false, durable: new Promise<void>((res, rej) => p.waiters.push({ res, rej })) };
  }

  private flush(recs: LogRecord[], t: number) {
    this.hit("flush");
    this.st.flushBatch(recs);
    this.writeSide();
    this.lastFlush = t;
    this.acct.flushes++;
    this.acct.flushed_events += recs.length;
    if (recs.length > this.acct.max_batch) this.acct.max_batch = recs.length;
  }

  /** Flushes the pending batch if it is due at t (timer in real mode, the replay clock in virtual mode). */
  advance(t: number) {
    const p = this.pending;
    if (!p || t < p.at) return;
    this.pending = null;
    try {
      this.flush(p.recs, p.at);
      if (this.o.virtual) this.addActive(p.firstMs, p.at);
      for (const w of p.waiters) w.res();
    } catch (e) {
      // the batch is lost: every waiting request fails (the Worker answers 202 anyway; the tracker does not retry)
      for (const w of p.waiters) w.rej(e);
    }
    if (!this.o.virtual) void this.schedule().catch(() => {});
  }

  /** An event is acknowledged (and counted as acked) only once its commit is durable; a failed commit loses it. */
  private async settle(durable: Promise<void>): Promise<void> {
    try {
      await durable;
    } catch (e) {
      this.acct.lost++;
      throw e;
    }
    this.acct.acked++;
  }

  /** One tracker request (the Worker already rejected bots and unknown sites with its own core call). */
  async ingest(f: Facts, tsUs?: number, drops?: Drop[]): Promise<{ ok: true } | { ok: false; reason: string }> {
    this.acct.requests++;
    this.acct.ingest_requests++;
    const t0 = this.now();
    if (drops?.length) this.addDrops(drops);
    const r = await this.parse(f, tsUs ?? t0 * 1000);
    if ("rejected" in r) {
      this.acct.rejected++;
      if (drops?.length) this.writeSide();
      return { ok: false, reason: r.rejected };
    }
    const s = this.submit(r, this.now());
    await this.settle(s.durable);
    await this.schedule();
    if (!this.o.virtual) this.addActive(t0, this.now());
    return { ok: true };
  }

  // ---------------------------------------------------------------- compaction alarm

  /** Sets the alarm to the earliest instant something is due (and only if that instant changes). */
  async schedule(): Promise<void> {
    const now = this.now();
    // paused (test) or migrating: compaction is off, so no alarm (the migration's last step re-plans);
    // without this guard an alarm with log pending would re-fire at once, forever
    if (this.paused || this.st.getMeta("migrating")) return;
    const s = await this.getState();
    const pending = this.st.lastId() - ((s.logPos as number) ?? 0);
    const c: number[] = [];
    const ls = this.lastStep;
    if (ls && ls.action !== "idle" && ls.action !== "conflict") c.push(now + this.o.stepGapMs);
    if (ls && ls.action === "conflict") c.push(now + this.o.stepGapMs);
    if (pending >= this.cfg.partEvents) c.push(now);
    else if (pending > 0) c.push(Math.max(now, s.lastPartUs / 1000 + this.cfg.partAgeUs / 1000));
    if (s.work.length) c.push((Math.floor(now / 86_400_000) + 1) * 86_400_000 + 61_000); // close days after UTC midnight
    if (s.trash?.length) c.push(Math.min(...s.trash.map(([, t]) => t / 1000)) + TRASH_GRACE_US / 1000);
    if (s.lastGcUs !== undefined || s.work.length) c.push((s.lastGcUs ?? 0) / 1000 + 86_400_000);
    if (!c.length) return;
    const at = Math.max(now, Math.min(...c));
    if (this.alarmAt !== null && this.alarmAt <= at && this.alarmAt >= now) return; // an earlier alarm will re-plan
    if (this.alarmAt === at) return;
    this.alarmAt = at;
    this.acct.set_alarms++;
    if (!this.o.virtual) this.host.setAlarm(at);
  }

  /** The alarm handler: one bounded compaction step plus the daily maintenance, then re-plan. */
  async alarm(): Promise<StepStats> {
    this.acct.requests++;
    this.acct.alarms++;
    this.alarmAt = null;
    const t0 = this.now();
    const w0 = coreNow();
    const c0 = this.core.coreMs;
    let step: StepStats;
    try {
      if (this.paused || this.st.getMeta("migrating")) step = { action: "idle" } as StepStats;
      else {
        step = await this.eng.tick(t0 * 1000);
        await this.eng.maintenance();
      }
    } catch (e) {
      // a failed step committed nothing (or committed and failed later: the next step sees it); retry
      // in 30 s ourselves rather than rely on the runtime's 6 retries
      this.state = null;
      this.lastStep = null;
      this.acct.steps.error = (this.acct.steps.error ?? 0) + 1;
      this.alarmAt = t0 + 30_000;
      this.acct.set_alarms++;
      if (!this.o.virtual) this.host.setAlarm(this.alarmAt);
      this.addActive(t0, this.o.virtual ? t0 : this.now());
      throw e;
    } finally {
      this.state = null;
    }
    const cm = this.core.coreMs - c0;
    this.acct.steps[step.action] = (this.acct.steps[step.action] ?? 0) + 1;
    this.acct.alarm_core_ms.push(Math.round(cm * 100) / 100);
    if (cm > this.acct.alarm_core_ms_max) this.acct.alarm_core_ms_max = cm;
    const wall = coreNow() - w0;
    this.acct.alarm_wall_ms += wall;
    this.lastStep = step;
    await this.schedule();
    this.addActive(t0, this.o.virtual ? t0 + wall : this.now());
    return step;
  }

  /** blocks before rollups (the block cache makes them the cheap path); off: the plan before the block cache */
  prefer = true;
  /** filter-set blocks at all (off: rollups and scans only) */
  fxOn = true;
  /** cold block computations yield to other requests (ingest) every this many stored events */
  yieldEvents = 400_000;

  /**
   * Dashboard and agent queries, computed here over the object's own storage (src/core/serve.ts): one
   * snapshot, filter-set blocks through the block cache (memory, then SQLite for sealed days).
   */
  async query(site: string, qs: Query[], o: Pick<ServeOpts, "useRollups" | "have" | "rt" | "meta" | "combined"> = {}, again = false): Promise<ServeReply> {
    if (!again) { // a second pass inside the same request is not another DO request
      this.acct.requests++;
      this.acct.read_requests++;
      this.acct.query_requests++;
    }
    const t0 = this.now();
    const w0 = coreNow();
    const c0 = this.core.coreMs;
    const st = this.st;
    try {
      return await serveQueries(this.core, st, site, qs, {
        ...o, codec: this.cfg.codec, prefer: this.prefer, fx: this.fxOn, yieldEvents: this.yieldEvents,
        cache: { get: (d, k, g, s) => st.fxcGet(d, k, g, s), put: (d, k, g, s, b) => st.fxcPut(d, k, g, s, b) },
      });
    } finally {
      st.fxcFlush();
      const wall = coreNow() - w0;
      this.acct.query_core_ms += this.core.coreMs - c0;
      this.acct.query_wall_ms += wall;
      this.acct.query_wall_ms_max = Math.max(this.acct.query_wall_ms_max, wall);
      this.addActive(t0, this.o.virtual ? t0 + wall : this.now());
    }
  }

  /**
   * The dashboard API v1 (src/core/v1.ts): the request is planned as queries and run by query() above, in one
   * DO request. overview also carries the config and (rt) the realtime numbers, so a cold dashboard load is one
   * request; with `have` = the etag of the answer the client holds, an unchanged overview is {same: true}.
   */
  async v1(site: string, req: V1Req, tz: string, nowUs: number, aud: Audience = "key"): Promise<any> {
    // v0.5: path rows carry titles (the titles version joins the etag), and the overview carries the bot
    // hits the Worker dropped (outside the etag, like realtime)
    if (req.kind === "realtime") {
      const r = await this.query(site, [], { rt: { now: nowUs } });
      return this.titledRt(realtimeOf(r.rt!));
    }
    if (req.kind === "export") {
      // the raw events of one local day (owner token only; the Worker checks)
      this.acct.requests++;
      this.acct.read_requests++;
      const evs = await exportEvents(this.core, this.st, site, localMidnight(req.day, tz), localMidnight(addDays(req.day, 1), tz));
      return { ndjson: evs.map(eventJson).join("\n") + (evs.length ? "\n" : ""), n: evs.length };
    }
    // "all": from the site's first local date with data (the oldest stored event)
    const first = req.q.period === "all" ? await this.firstDate(site, tz) : null;
    if (req.kind === "list") {
      const plan = planList(site, tz, nowUs, req, first);
      const r = await this.query(site, plan.queries);
      const rows = r.results.map((x) => x.rows ?? []);
      const q2 = plan.ch?.second(rows);
      const extra = q2 ? (await this.query(site, [q2], {}, true)).results[0].rows ?? [] : null;
      const page = plan.assembleWith(rows, extra);
      return { ...page, rows: this.titled(req.dim, page.rows), stats: r.stats };
    }
    const plan = planOverview(site, tz, nowUs, req.q, first);
    // a title change alone must change the etag: ".t<ver>" rides on the data etag; so does a note edit
    // (".n<ver>", "p" when only public notes are shown, so a public copy never stands in for the owner's)
    const tv = this.titlesVer(), nv = this.notes.version();
    const suffix = (tv ? ".t" + tv : "") + (nv ? ".n" + nv + (aud === "public" ? "p" : "") : "");
    const have = req.have === null || !suffix ? req.have : req.have.endsWith(suffix) ? req.have.slice(0, -suffix.length) : null;
    const r = await this.query(site, plan.queries, { rt: req.rt ? { now: nowUs } : undefined, combined: { hashOf: combinedEtag, haveAll: have } });
    const today = localMidnight(localDate(nowUs, tz), tz);
    const dropped = { today: this.droppedIn(today, nowUs + 1), period: this.droppedIn(plan.r.fromUs, Math.min(plan.r.toUs, nowUs + 1)) };
    // no_data_yet (v0.5 first run): nothing was ever logged for this site; free, the log head is in memory
    const head = { etag: r.etag + suffix, config: { ...configOf(site, tz, nowUs), ...(this.st.lastId() ? {} : { no_data_yet: true as const }) }, ...(r.rt ? { realtime: this.titledRt(realtimeOf(r.rt)) } : {}), dropped, stats: r.stats };
    if (r.etag === have) return { ...head, same: true };
    // the channel list's second pass (referrers of hits without utm_medium), only when the range has utm_medium;
    // the combined etag already covers it (the same days)
    const rows = r.results.map((x) => x.rows ?? []);
    const q2 = plan.ch.second(rows);
    const extra = q2 ? (await this.query(site, [q2], {}, true)).results[0].rows ?? [] : null;
    const ov = plan.assembleWith(rows, extra);
    for (const d of Object.keys(ov.lists) as (keyof typeof ov.lists)[]) ov.lists[d] = { ...ov.lists[d], rows: this.titled(d, ov.lists[d].rows) };
    return { ...head, ...ov, annotations: this.notes.list(ov.range.from, ov.range.to, aud) };
  }

  /** the last few raw files, keyed by day + format and checked against the data they were made of:
   *  DuckDB without force_download asks for one file three times (HEAD, a range GET, a GET), computed once */
  #raw = new Map<string, { ident: string; bytes: Uint8Array; n: number; ms?: Record<string, number> }>();
  /** the escape hatch (src/core/raw.ts): one local day's stored events as a file; one DO request */
  async raw(site: string, day: string, f: RawFormat, tz: string): Promise<{ bytes: Uint8Array; n: number; cached: boolean; core_ms: number; wall_ms: number; ms?: Record<string, number> }> {
    this.acct.requests++;
    this.acct.read_requests++;
    const w0 = coreNow(), c0 = this.core.coreMs;
    const from = localMidnight(day, tz), to = localMidnight(addDays(day, 1), tz);
    const snap = await rawSnapshot(this.st, site, from, to);
    const key = day + "." + f;
    let hit = this.#raw.get(key);
    const cached = !!hit && hit.ident === snap.ident;
    if (!cached) {
      const d = await rawEvents(this.core, this.st, site, from, to, snap);
      const t = coreNow();
      hit = { ident: snap.ident, bytes: await rawFile(d, f, tz, site, day), n: d.evs.length, ms: d.ms };
      hit.ms!.encode = coreNow() - t;
      this.#raw.delete(key);
      this.#raw.set(key, hit);
      let size = 0;
      for (const v of this.#raw.values()) size += v.bytes.length;
      for (const k of this.#raw.keys()) { if (size <= 8 << 20 || this.#raw.size <= 1) break; size -= this.#raw.get(k)!.bytes.length; this.#raw.delete(k); }
    }
    return { bytes: hit!.bytes, n: hit!.n, cached, core_ms: this.core.coreMs - c0, wall_ms: coreNow() - w0, ...(cached ? {} : { ms: hit!.ms }) };
  }

  /** the local date of the site's oldest stored event (null: no data) */
  private async firstDate(site: string, tz: string): Promise<string | null> {
    const snap = await this.st.snapshot(site, -1e9, 1e9);
    let t = Infinity;
    for (const r of snap.rows) if (r.site === site) for (const g of r.segs) if (!g.rollupOnly && g.n) t = Math.min(t, g.tmin);
    for (const x of snap.tail) if (x.site === site) t = Math.min(t, decodeEvent(x.data).ts);
    return Number.isFinite(t) ? localDate(t, tz) : null;
  }

  // ---------------------------------------------------------------- virtual-time replay (test mode)

  /** Runs everything due up to t on the virtual clock: batch flushes and alarms in time order. */
  async runUntil(t: number) {
    for (;;) {
      const f = this.pending ? this.pending.at : Infinity;
      const a = this.alarmAt ?? Infinity;
      const next = Math.min(f, a);
      if (next > t) break;
      if (f <= a) {
        this.vnow = f;
        this.advance(f);
        await this.schedule();
      } else {
        this.maybeHibernate(a);
        this.vnow = a;
        await this.alarm().catch((e) => {
          if (!this.tolerate(e)) throw e;
        });
      }
    }
  }

  private asleep = false;
  private maybeHibernate(t: number) {
    if (!this.asleep && !this.pending && t - this.lastActiveEnd >= HIBERNATE_IDLE_MS && this.lastActiveEnd > -Infinity) {
      this.wake(); // counted now, paid (reload rows, CPU) by the next request
      this.asleep = true;
    }
  }

  /**
   * Replays tracker requests (cforacle bulk items with their own ts) as if each came alone, in arrival
   * order. Arrival time = max(ts seen so far): the generator delivers some events late, a real Worker
   * would stamp them at arrival. Returns the number accepted.
   */
  async bulk(items: (Facts & { ts: number })[]): Promise<number> {
    let n = 0;
    for (const it of items) {
      const t = Math.max(this.vnow, Math.floor(it.ts / 1000));
      await this.runUntil(t);
      this.maybeHibernate(t);
      this.vnow = t;
      this.acct.requests++;
      this.acct.ingest_requests++;
      const r = await this.parse(it, it.ts);
      if ("rejected" in r) {
        this.acct.rejected++;
        this.addActive(t, t);
        continue;
      }
      const s = this.submit(r, t);
      if (s.immediate) this.addActive(t, t);
      this.settle(s.durable).catch(() => {}); // the replay does not wait: the batch commits at lastCommit + W
      await this.schedule();
      n++;
    }
    return n;
  }

  /** Test mode: moves the virtual clock to t, running due flushes and alarms (the end of a replay). */
  async advanceTo(t: number) {
    await this.runUntil(t);
    this.maybeHibernate(t);
    this.vnow = Math.max(this.vnow, t);
  }

  /** Owner/test: run compaction steps now (flushes the pending batch first). */
  async compact(nowUs: number | undefined, steps: number, force: boolean, maintenance: boolean) {
    if (this.pending) this.advance(Math.max(this.now(), this.pending.at));
    if (this.o.virtual && nowUs !== undefined) this.vnow = Math.max(this.vnow, nowUs / 1000);
    this.state = null;
    if (maintenance) return await this.eng.maintenance(true);
    const runs = await this.eng.compactAll(steps, nowUs ?? this.now() * 1000, force);
    this.state = null;
    await this.schedule();
    return { ...runs[runs.length - 1], runs: runs.length > 1 ? runs.length : undefined };
  }

  /**
   * One-off upgrade of pre-v0.5 data (POST /api/admin/rewrite, owner key): every stored day through the v0.5 URL
   * hygiene (Engine.rewriteSite). The pending ingest batch is flushed first so the drain sees it. Idempotent.
   */
  async rewrite(o: RewriteOpts & { dropDays?: number[] }) {
    if (this.pending) this.advance(Math.max(this.now(), this.pending.at));
    this.state = null;
    const r = await this.eng.rewriteSite(this.site, o, this.now() * 1000);
    this.state = null;
    await this.schedule();
    return r;
  }

  /** A crash or restart of the object: the pending batch is gone and its requests fail. Returns how many. */
  kill(): number {
    const p = this.pending;
    this.pending = null;
    if (!p) return 0;
    const e = new Error("durable object reset");
    for (const w of p.waiters) w.rej(e);
    return p.recs.length;
  }

  /** Carries the virtual clock and the counters over to a fresh instance (tests: restart). */
  adopt(prev: SiteLog) {
    this.vnow = prev.vnow;
    this.acct = prev.acct;
    this.iv = prev.iv;
    this.lastFlush = prev.lastFlush;
    this.alarmAt = prev.alarmAt; // the alarm is persisted by the runtime
    this.acct.wakes++;
  }

  stats(gates: number[] = [0, 2, 5, 10, 25]) {
    const { alarm_core_ms, ...a } = this.acct;
    const cm = [...alarm_core_ms].sort((x, y) => x - y);
    const q = (p: number) => (cm.length ? cm[Math.min(cm.length - 1, Math.floor(p * cm.length))] : 0);
    return {
      ...a, active_ms: Object.fromEntries(gates.map((g) => [g, Math.round(this.activeMs(g))])), lifetimes: this.iv.length / 2, alarm_core_ms_p50: q(0.5), alarm_core_ms_p95: q(0.95), alarm_core_ms_over10: cm.filter((x) => x > 10).length,
      sql: { ...this.st.meter }, vnow: this.vnow, alarm_at: this.alarmAt, pending: this.pending?.recs.length ?? 0,
    };
  }

  resetStats() {
    this.acct = newAcct();
    this.iv = [];
    this.st.meter = newMeter();
  }

  /** tests: which errors are injected crashes (swallowed by the virtual replay like a failed alarm) */
  tolerate: (e: unknown) => boolean = () => false;

  private hit(p: string) {
    if (this.hook) this.hook(p);
  }
}
