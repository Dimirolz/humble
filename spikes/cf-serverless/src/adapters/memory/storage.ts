// In-memory Storage: the reference adapter for tests (and the shape every adapter must match).
import type { Storage, LogRecord, State, DayRow, Versioned, LogPos, LegacyDayEntry } from "../../core/interfaces.ts";

export class MemoryStorage implements Storage {
  log: { id: number; rec: LogRecord }[] = [];
  objects = new Map<string, { bytes: Uint8Array; uploadedMs: number }>();
  state: Versioned<State> | null = null;
  days = new Map<string, DayRow>();
  salts = new Map<number, Uint8Array>();
  legacy: { logPos: LogPos; sites: Record<string, { days: Record<string, LegacyDayEntry> }> } | null = null;
  legacyBlobs = new Map<string, Uint8Array>();
  meter = { objectPuts: 0, objectGets: 0, objectBytesRead: 0, commits: 0 };

  async appendEvents(recs: LogRecord[]) {
    // like a SQLite INTEGER PRIMARY KEY without AUTOINCREMENT: max(id) + 1, so an emptied log restarts at 1
    for (const rec of recs) this.log.push({ id: (this.log.length ? this.log[this.log.length - 1].id : 0) + 1, rec });
  }
  async readLog(since: LogPos, limit: number) {
    const s = (since as number) ?? 0;
    const recs: LogRecord[] = [];
    let pos = s;
    for (const x of this.log) {
      if (x.id <= s) continue;
      if (recs.length >= limit) break;
      recs.push(x.rec);
      pos = x.id;
    }
    return { recs, pos };
  }
  async logPending(since: LogPos) {
    const s = (since as number) ?? 0;
    return this.log.length ? Math.max(0, this.log[this.log.length - 1].id - s) : 0;
  }
  async trimLog(upTo: LogPos) {
    // like D1: keep the newest compacted record (ids never restart), so readers must honour logPos
    this.log = this.log.filter((x) => x.id >= (upTo as number));
  }
  async putObject(key: string, bytes: Uint8Array) {
    this.meter.objectPuts++;
    this.objects.set(key, { bytes: bytes.slice(), uploadedMs: Date.now() });
  }
  async getObject(key: string, ranges?: [number, number][]) {
    const o = this.objects.get(key);
    if (!o) return null;
    const b = o.bytes;
    if (!ranges) {
      this.meter.objectGets++;
      this.meter.objectBytesRead += b.length;
      return [b];
    }
    this.meter.objectGets += ranges.length;
    return ranges.map(([off, l]) => {
      this.meter.objectBytesRead += l;
      return b.subarray(off, off + l);
    });
  }
  async deleteObjects(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }
  async listObjects(prefix: string) {
    return [...this.objects].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, uploadedMs: o.uploadedMs }));
  }
  async getState() {
    return this.state ? structuredClone(this.state) : null;
  }
  async getDays(site: string | null, from: number, to: number, sinceVer = 0) {
    return [...this.days.values()].filter((r) => (site === null || r.site === site) && r.day >= from && r.day <= to && (r.ver ?? 0) > sinceVer).map((r) => structuredClone(r));
  }
  async snapshot(site: string, from: number, to: number, sinceVer = 0, afterId = 0) {
    const state = await this.getState();
    const rows = await this.getDays(site, from, to, sinceVer);
    const s = Math.max((state?.body.logPos as number) ?? 0, afterId);
    const tail = this.log.filter((x) => x.id > s && x.rec.site === site).map((x) => ({ ...x.rec, id: x.id }));
    return { state, rows, tail };
  }
  async getDay(site: string, day: number) {
    const r = this.days.get(site + "\u0000" + day);
    return r ? structuredClone(r) : null;
  }
  async commit(expected: number, state: State, days: DayRow[]) {
    if ((this.state?.version ?? 0) !== expected) return false;
    this.meter.commits++;
    this.state = { version: expected + 1, body: structuredClone(state) };
    for (const d of days) this.days.set(d.site + "\u0000" + d.day, { ...structuredClone(d), ver: expected + 1 });
    return true;
  }
  async legacyManifest() {
    return this.legacy ? structuredClone(this.legacy) : null;
  }
  async getLegacyBlob(key: string) {
    return this.legacyBlobs.get(key) ?? null;
  }
  async deleteLegacyBlobs(keys: string[]) {
    for (const k of keys) this.legacyBlobs.delete(k);
  }
  async getSalt(day: number, create: boolean) {
    let s = this.salts.get(day);
    if (!s && create) {
      s = crypto.getRandomValues(new Uint8Array(16));
      this.salts.set(day, s);
    }
    return s ?? null;
  }
  async dropSaltsBefore(day: number) {
    for (const d of this.salts.keys()) if (d < day) this.salts.delete(d);
  }
}
