// Storage on D1 (log, manifest, salts, and blobs unless R2 is switched on).
import type { Storage, LogRecord, Manifest, Versioned, LogPos } from "../../core/interfaces.ts";
import { DAY_US } from "../../core/interfaces.ts";

export interface D1Options {
  trim: "delete" | "drop"; // delete compacted rows, or keep one table per UTC day and DROP it when done
  chunk: number; // blob chunk size in D1
  r2?: R2Bucket; // blobs in R2 instead of D1
  dropGraceDays: number;
  dataClock?: boolean; // test mode: "today" is the newest day in the log, not the wall clock
}

export class D1Storage implements Storage {
  meter = { rows_read: 0, rows_written: 0, queries: 0 };
  private tables = new Set<number>();
  db: D1Database;
  o: D1Options;
  constructor(db: D1Database, o: D1Options) {
    this.db = db;
    this.o = o;
  }

  private acc(r: D1Result | D1Result[]) {
    for (const x of Array.isArray(r) ? r : [r]) {
      this.meter.rows_read += x.meta?.rows_read ?? 0;
      this.meter.rows_written += x.meta?.rows_written ?? 0;
      this.meter.queries++;
    }
  }
  private async all<T = any>(sql: string, ...args: unknown[]): Promise<T[]> {
    const r = await this.db.prepare(sql).bind(...args).all<T>();
    this.acc(r);
    return r.results;
  }
  private async run(sql: string, ...args: unknown[]): Promise<D1Result> {
    const r = await this.db.prepare(sql).bind(...args).run();
    this.acc(r);
    return r;
  }
  private async batch(stmts: D1PreparedStatement[]) {
    for (let i = 0; i < stmts.length; i += 50) this.acc(await this.db.batch(stmts.slice(i, i + 50)));
  }

  async appendEvents(recs: LogRecord[]) {
    if (this.o.trim === "delete") {
      await this.batch(recs.map((r) => this.db.prepare("INSERT INTO log (site, day, data) VALUES (?, ?, ?)").bind(r.site, r.day, r.data)));
      return;
    }
    const byDay = new Map<number, LogRecord[]>();
    for (const r of recs) (byDay.get(r.day) ?? byDay.set(r.day, []).get(r.day)!).push(r);
    for (const [day, rs] of byDay) {
      const ins = () => this.batch(rs.map((r) => this.db.prepare(`INSERT INTO log_${day} (site, day, data) VALUES (?, ?, ?)`).bind(r.site, r.day, r.data)));
      try {
        await ins();
      } catch (e: any) {
        if (!/no such table/.test(String(e?.message))) throw e;
        await this.run(`CREATE TABLE IF NOT EXISTS log_${day} (id INTEGER PRIMARY KEY, site TEXT NOT NULL, day INTEGER NOT NULL, data BLOB NOT NULL)`);
        await ins();
      }
    }
  }

  async readLog(since: LogPos, limit: number) {
    const conv = (rows: any[]): LogRecord[] => rows.map((r) => ({ site: r.site, day: r.day, data: new Uint8Array(r.data) }));
    if (this.o.trim === "delete") {
      const s = (since as number) ?? 0;
      const rows = await this.all("SELECT id, site, day, data FROM log WHERE id > ? ORDER BY id LIMIT ?", s, limit);
      return { recs: conv(rows), pos: rows.length ? rows[rows.length - 1].id : s };
    }
    const pos: Record<string, number> = { ...((since as Record<string, number>) ?? {}) };
    const names = await this.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'log\\_%' ESCAPE '\\'");
    const days = names.map((n) => +n.name.slice(4)).filter((d) => Number.isFinite(d)).sort((a, b) => a - b);
    for (const k of Object.keys(pos)) if (!days.includes(+k)) delete pos[k]; // dropped tables
    const recs: LogRecord[] = [];
    for (const d of days) {
      if (recs.length >= limit) break;
      const rows = await this.all(`SELECT id, site, day, data FROM log_${d} WHERE id > ? ORDER BY id LIMIT ?`, pos[d] ?? 0, limit - recs.length);
      if (rows.length) pos[d] = rows[rows.length - 1].id;
      recs.push(...conv(rows));
    }
    return { recs, pos };
  }

  async trimLog(upTo: LogPos, nowUs: number) {
    if (this.o.trim === "delete") {
      // keep the newest compacted row: rowids then stay monotonic even when the table empties
      await this.run("DELETE FROM log WHERE id < ?", upTo as number);
      return;
    }
    const ent = Object.entries((upTo as Record<string, number>) ?? {});
    const today = this.o.dataClock ? Math.max(0, ...ent.map(([k]) => +k)) : Math.floor(nowUs / DAY_US);
    for (const [k, id] of ent) {
      const d = +k;
      if (d >= today - this.o.dropGraceDays) continue;
      const m = await this.all<{ m: number | null }>(`SELECT max(id) AS m FROM log_${d}`);
      if ((m[0]?.m ?? 0) <= id) await this.run(`DROP TABLE IF EXISTS log_${d}`);
    }
  }

  async putBlob(key: string, bytes: Uint8Array) {
    if (this.o.r2) {
      await this.o.r2.put(key, bytes);
      return;
    }
    const st: D1PreparedStatement[] = [];
    for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += this.o.chunk, idx++) {
      st.push(this.db.prepare("INSERT OR REPLACE INTO blobs (key, idx, data) VALUES (?, ?, ?)").bind(key, idx, bytes.subarray(i, i + this.o.chunk)));
    }
    await this.batch(st);
  }

  async getBlob(key: string, ranges?: [number, number][]) {
    if (this.o.r2) {
      if (!ranges) {
        const o = await this.o.r2.get(key);
        return o ? [new Uint8Array(await o.arrayBuffer())] : null;
      }
      const out = await Promise.all(ranges.map(async ([offset, length]) => {
        if (length === 0) return new Uint8Array(0);
        const o = await this.o.r2!.get(key, { range: { offset, length } });
        return o ? new Uint8Array(await o.arrayBuffer()) : null;
      }));
      return out.some((x) => x === null) ? null : (out as Uint8Array[]);
    }
    const C = this.o.chunk;
    if (!ranges) {
      const rows = await this.all<{ data: ArrayBuffer }>("SELECT data FROM blobs WHERE key = ? ORDER BY idx", key);
      if (!rows.length) return null;
      const parts = rows.map((r) => new Uint8Array(r.data));
      const n = parts.reduce((s, p) => s + p.length, 0);
      const out = new Uint8Array(n);
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return [out];
    }
    // one query for the chunks the ranges touch (rows read = chunks), sliced here
    const need = new Set<number>();
    for (const [off, len] of ranges) for (let i = Math.floor(off / C); i * C < off + len; i++) need.add(i);
    const out = ranges.map(([, len]) => new Uint8Array(len));
    if (!need.size) return out;
    const idxs = [...need].sort((a, b) => a - b);
    const chunks = new Map<number, Uint8Array>();
    for (let i = 0; i < idxs.length; i += 90) {
      const part = idxs.slice(i, i + 90);
      const rows = await this.all<{ idx: number; data: ArrayBuffer }>(`SELECT idx, data FROM blobs WHERE key = ? AND idx IN (${part.map(() => "?").join(",")})`, key, ...part);
      for (const r of rows) chunks.set(r.idx, new Uint8Array(r.data));
    }
    if (chunks.size !== idxs.length) return null;
    ranges.forEach(([off, len], ri) => {
      for (let p = off; p < off + len; ) {
        const idx = Math.floor(p / C);
        const e = Math.min(off + len, (idx + 1) * C);
        out[ri].set(chunks.get(idx)!.subarray(p - idx * C, e - idx * C), p - off);
        p = e;
      }
    });
    return out;
  }

  async deleteBlobs(keys: string[]) {
    if (!keys.length) return;
    if (this.o.r2) {
      await this.o.r2.delete(keys);
      return;
    }
    await this.batch(keys.map((k) => this.db.prepare("DELETE FROM blobs WHERE key = ?").bind(k)));
  }

  async getManifest(): Promise<Versioned<Manifest> | null> {
    const r = await this.all<{ version: number; body: string }>("SELECT version, body FROM manifest WHERE id = 1");
    return r.length ? { version: r[0].version, body: JSON.parse(r[0].body) } : null;
  }

  async casManifest(expected: number, body: Manifest) {
    const b = JSON.stringify(body);
    const r = expected === 0
      ? await this.run("INSERT INTO manifest (id, version, body) VALUES (1, 1, ?) ON CONFLICT (id) DO NOTHING", b)
      : await this.run("UPDATE manifest SET version = version + 1, body = ? WHERE id = 1 AND version = ?", b, expected);
    return (r.meta?.changes ?? 0) === 1;
  }

  async getSalt(day: number, create: boolean) {
    let r = await this.all<{ salt: ArrayBuffer }>("SELECT salt FROM salts WHERE day = ?", day);
    if (!r.length && create) {
      await this.run("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", day, crypto.getRandomValues(new Uint8Array(16)));
      r = await this.all("SELECT salt FROM salts WHERE day = ?", day);
    }
    return r.length ? new Uint8Array(r[0].salt) : null;
  }

  async dropSaltsBefore(day: number) {
    await this.run("DELETE FROM salts WHERE day < ?", day);
  }
}
