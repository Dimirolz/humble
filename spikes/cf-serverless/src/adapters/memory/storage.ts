// In-memory Storage: the reference adapter for tests (and the shape every adapter must match).
import type { Storage, LogRecord, Manifest, Versioned, LogPos } from "../../core/interfaces.ts";

export class MemoryStorage implements Storage {
  log: { id: number; rec: LogRecord }[] = [];
  nextId = 1;
  blobs = new Map<string, Uint8Array>();
  man: Versioned<Manifest> | null = null;
  salts = new Map<number, Uint8Array>();

  async appendEvents(recs: LogRecord[]) {
    for (const rec of recs) this.log.push({ id: this.nextId++, rec });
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
  async trimLog(upTo: LogPos) {
    this.log = this.log.filter((x) => x.id > (upTo as number));
  }
  async putBlob(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes.slice());
  }
  async getBlob(key: string, ranges?: [number, number][]) {
    const b = this.blobs.get(key);
    if (!b) return null;
    if (!ranges) return [b];
    return ranges.map(([o, l]) => b.subarray(o, o + l));
  }
  async deleteBlobs(keys: string[]) {
    for (const k of keys) this.blobs.delete(k);
  }
  async getManifest() {
    return this.man ? structuredClone(this.man) : null;
  }
  async casManifest(expected: number, body: Manifest) {
    if ((this.man?.version ?? 0) !== expected) return false;
    this.man = { version: expected + 1, body: structuredClone(body) };
    return true;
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
