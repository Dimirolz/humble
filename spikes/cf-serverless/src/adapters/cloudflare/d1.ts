// Storage on D1 (log, manifest, salts) and R2 (segment objects). Without an R2 binding the objects go
// to D1 in 1 MB chunk rows, so a deploy works before R2 is enabled on the account.
import type { Storage, LogRecord, State, DayRow, Versioned, LogPos, LegacyDayEntry } from "../../core/interfaces.ts";
import { DAY_US } from "../../core/interfaces.ts";

export interface D1Options {
  trim: "delete" | "drop"; // delete compacted rows, or keep one table per UTC day and DROP it when done
  chunk: number; // object chunk size in D1 (no R2)
  r2?: R2Bucket;
  dropGraceDays: number;
  dataClock?: boolean; // test mode: "today" is the newest day in the log, not the wall clock
}

export class D1Storage implements Storage {
  meter = { rows_read: 0, rows_written: 0, queries: 0, r2_a: 0, r2_b: 0 };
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
    const out: D1Result[] = [];
    for (let i = 0; i < stmts.length; i += 50) {
      const r = await this.db.batch(stmts.slice(i, i + 50));
      this.acc(r);
      out.push(...r);
    }
    return out;
  }

  // ------------------------------------------------------------ raw log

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

  private async logDays(): Promise<number[]> {
    const names = await this.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'log\\_%' ESCAPE '\\'");
    return names.map((n) => +n.name.slice(4)).filter((d) => Number.isFinite(d)).sort((a, b) => a - b);
  }

  async readLog(since: LogPos, limit: number) {
    const conv = (rows: any[]): LogRecord[] => rows.map((r) => ({ site: r.site, day: r.day, data: new Uint8Array(r.data) }));
    if (this.o.trim === "delete") {
      const s = (since as number) ?? 0;
      const rows = await this.all("SELECT id, site, day, data FROM log WHERE id > ? ORDER BY id LIMIT ?", s, limit);
      return { recs: conv(rows), pos: rows.length ? rows[rows.length - 1].id : s };
    }
    const pos: Record<string, number> = { ...((since as Record<string, number>) ?? {}) };
    const days = await this.logDays();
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

  async logPending(since: LogPos) {
    // max(rowid) is O(1); the trim keeps the newest compacted row, so ids never restart
    if (this.o.trim === "delete") {
      const r = await this.all<{ m: number | null }>("SELECT max(id) AS m FROM log");
      return Math.max(0, (r[0]?.m ?? 0) - ((since as number) ?? 0));
    }
    const pos = (since as Record<string, number>) ?? {};
    let n = 0;
    for (const d of await this.logDays()) {
      const r = await this.all<{ m: number | null }>(`SELECT max(id) AS m FROM log_${d}`);
      n += Math.max(0, (r[0]?.m ?? 0) - (pos[d] ?? 0));
    }
    return n;
  }

  async trimLog(upTo: LogPos, nowUs: number) {
    if (this.o.trim === "delete") {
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

  // ------------------------------------------------------------ segment objects

  async putObject(key: string, bytes: Uint8Array) {
    if (this.o.r2) {
      this.meter.r2_a++;
      await this.o.r2.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream", cacheControl: "public, max-age=31536000, immutable" } });
      return;
    }
    const t = Date.now();
    const st: D1PreparedStatement[] = [];
    for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += this.o.chunk, idx++) {
      st.push(this.db.prepare("INSERT OR REPLACE INTO obj (key, idx, t, data) VALUES (?, ?, ?, ?)").bind(key, idx, t, bytes.subarray(i, i + this.o.chunk)));
    }
    await this.batch(st);
  }

  async getObject(key: string, ranges?: [number, number][]) {
    if (this.o.r2) {
      const r2 = this.o.r2;
      if (!ranges) {
        this.meter.r2_b++;
        const o = await r2.get(key);
        return o ? [new Uint8Array(await o.arrayBuffer())] : null;
      }
      const out = await Promise.all(ranges.map(async ([offset, length]) => {
        if (length === 0) return new Uint8Array(0);
        this.meter.r2_b++;
        const o = await r2.get(key, { range: { offset, length } });
        return o ? new Uint8Array(await o.arrayBuffer()) : null;
      }));
      return out.some((x) => x === null) ? null : (out as Uint8Array[]);
    }
    return this.chunked("obj", key, ranges);
  }

  /** Reads a chunked D1 object (rows read = chunks touched), whole or as ranges. */
  private async chunked(table: string, key: string, ranges?: [number, number][]): Promise<Uint8Array[] | null> {
    const C = this.o.chunk;
    if (!ranges) {
      const rows = await this.all<{ data: ArrayBuffer }>(`SELECT data FROM ${table} WHERE key = ? ORDER BY idx`, key);
      if (!rows.length) return null;
      return [concat(rows.map((r) => new Uint8Array(r.data)))];
    }
    const need = new Set<number>();
    for (const [off, len] of ranges) for (let i = Math.floor(off / C); i * C < off + len; i++) need.add(i);
    const out = ranges.map(([, len]) => new Uint8Array(len));
    if (!need.size) return out;
    const idxs = [...need].sort((a, b) => a - b);
    const chunks = new Map<number, Uint8Array>();
    for (let i = 0; i < idxs.length; i += 90) {
      const part = idxs.slice(i, i + 90);
      const rows = await this.all<{ idx: number; data: ArrayBuffer }>(`SELECT idx, data FROM ${table} WHERE key = ? AND idx IN (${part.map(() => "?").join(",")})`, key, ...part);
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

  async deleteObjects(keys: string[]) {
    if (!keys.length) return;
    if (this.o.r2) {
      for (let i = 0; i < keys.length; i += 1000) await this.o.r2.delete(keys.slice(i, i + 1000)); // deletes are free (no class)
      return;
    }
    await this.batch(keys.map((k) => this.db.prepare("DELETE FROM obj WHERE key = ?").bind(k)));
  }

  async listObjects(prefix: string) {
    if (this.o.r2) {
      const out: { key: string; uploadedMs: number }[] = [];
      let cursor: string | undefined;
      do {
        this.meter.r2_a++;
        const r = await this.o.r2.list({ prefix, cursor, limit: 1000 });
        for (const o of r.objects) out.push({ key: o.key, uploadedMs: o.uploaded.getTime() });
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      return out;
    }
    const rows = await this.all<{ key: string; t: number }>("SELECT key, min(t) AS t FROM obj WHERE key >= ? AND key < ? AND idx = 0 GROUP BY key", prefix, prefix + "\uffff");
    return rows.map((r) => ({ key: r.key, uploadedMs: r.t }));
  }

  // ------------------------------------------------------------ manifest

  async getState(): Promise<Versioned<State> | null> {
    const r = await this.all<{ version: number; body: string }>("SELECT version, body FROM m_state WHERE id = 1");
    return r.length ? { version: r[0].version, body: JSON.parse(r[0].body) } : null;
  }

  async getDays(site: string | null, from: number, to: number, sinceVer = 0): Promise<DayRow[]> {
    const rows = site === null
      ? await this.all<{ site: string; day: number; ver: number; body: string }>("SELECT site, day, ver, body FROM m_days WHERE day BETWEEN ? AND ? AND ver > ?", from, to, sinceVer)
      : await this.all<{ site: string; day: number; ver: number; body: string }>("SELECT site, day, ver, body FROM m_days WHERE site = ? AND day BETWEEN ? AND ? AND ver > ?", site, from, to, sinceVer);
    return rows.map((r) => ({ ...JSON.parse(r.body), site: r.site, day: r.day, ver: r.ver }));
  }

  async snapshot(site: string, from: number, to: number, sinceVer = 0, afterId = 0) {
    const conv = (rows: any[]): LogRecord[] => rows.map((r) => ({ site: r.site, day: r.day, data: new Uint8Array(r.data), id: r.id }));
    if (this.o.trim === "delete") {
      // one batch = one transaction: the tail is exactly the log after the state's position
      const r = await this.db.batch([
        this.db.prepare("SELECT version, body FROM m_state WHERE id = 1"),
        this.db.prepare("SELECT site, day, ver, body FROM m_days WHERE site = ? AND day BETWEEN ? AND ? AND ver > ?").bind(site, from, to, sinceVer),
        // afterId: the client already holds the tail up to there (rows read = only the new records)
        this.db.prepare("SELECT id, site, day, data FROM log WHERE id > max(?, coalesce((SELECT json_extract(body, '$.logPos') FROM m_state WHERE id = 1), 0)) AND site = ? ORDER BY id").bind(afterId, site),
      ]);
      this.acc(r);
      const st = r[0].results as any[];
      return {
        state: st.length ? { version: st[0].version, body: JSON.parse(st[0].body) } : null,
        rows: (r[1].results as any[]).map((x) => ({ ...JSON.parse(x.body), site: x.site, day: x.day, ver: x.ver })),
        tail: conv(r[2].results as any[]),
      };
    }
    // per-day log tables: separate reads (a DROP only follows a commit that moved past the table)
    const state = await this.getState();
    const rows = await this.getDays(site, from, to, sinceVer);
    const tail: LogRecord[] = [];
    let pos = state?.body.logPos ?? null;
    for (;;) {
      const x = await this.readLog(pos, 10_000);
      for (const rec of x.recs) if (rec.site === site) tail.push(rec);
      if (x.recs.length < 10_000) break;
      pos = x.pos;
    }
    return { state, rows, tail };
  }

  async getDay(site: string, day: number) {
    return (await this.getDays(site, day, day))[0] ?? null;
  }

  /**
   * One D1 batch (a transaction): bump the state version if it is still `expected`, tagging the row with
   * a fresh commit id; each day row is written only if the state row carries that id, i.e. only if this
   * commit won the compare-and-swap.
   */
  async commit(expected: number, state: State, days: DayRow[]) {
    const cid = crypto.randomUUID();
    const b = JSON.stringify(state);
    const head = expected === 0
      ? this.db.prepare("INSERT INTO m_state (id, version, cid, body) VALUES (1, 1, ?, ?) ON CONFLICT (id) DO NOTHING").bind(cid, b)
      : this.db.prepare("UPDATE m_state SET version = version + 1, cid = ?, body = ? WHERE id = 1 AND version = ?").bind(cid, b, expected);
    const rows = days.map((d) => {
      const { site, day, ver: _v, ...rest } = d;
      return this.db
        .prepare("INSERT INTO m_days (site, day, ver, body) SELECT ?, ?, ?, ? WHERE (SELECT cid FROM m_state WHERE id = 1) = ? ON CONFLICT (site, day) DO UPDATE SET ver = excluded.ver, body = excluded.body")
        .bind(site, day, expected + 1, JSON.stringify(rest), cid);
    });
    const r = await this.db.batch([head, ...rows]); // one transaction, never split
    this.acc(r);
    return (r[0].meta?.changes ?? 0) === 1;
  }

  // ------------------------------------------------------------ v0.1 data (one-shot migration)

  async legacyManifest() {
    try {
      const r = await this.all<{ body: string }>("SELECT body FROM manifest WHERE id = 1");
      return r.length ? JSON.parse(r[0].body) : null;
    } catch {
      return null; // no v0.1 tables
    }
  }
  async getLegacyBlob(key: string) {
    if (this.o.r2) {
      const o = await this.o.r2.get(key); // v0.1 with BLOB_BACKEND=r2
      if (o) return new Uint8Array(await o.arrayBuffer());
    }
    return (await this.chunked("blobs", key))?.[0] ?? null;
  }
  async deleteLegacyBlobs(keys: string[]) {
    await this.batch(keys.map((k) => this.db.prepare("DELETE FROM blobs WHERE key = ?").bind(k)));
  }

  // ------------------------------------------------------------ salts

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

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
