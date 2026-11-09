// Node test host for the DO storage: node:sqlite behind the Sql interface, nested transactions via
// savepoints (like ctx.storage.transactionSync), and an in-memory R2 bucket for variant A. Rows read
// here are the rows a statement returns (node:sqlite has no scan counter); the cost numbers come from
// workerd's cursors, not from this file.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Sql, SqlCursor } from "../src/adapters/do/storage.ts";

export class NodeSql implements Sql {
  db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  private depth = 0;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
  }
  exec(query: string, ...b: unknown[]): SqlCursor {
    let st = this.stmts.get(query);
    if (!st) this.stmts.set(query, (st = this.db.prepare(query)));
    const args = b.map((x) => (x instanceof Uint8Array && !(x instanceof Buffer) ? x : x)) as any[];
    if (/^\s*(SELECT|WITH)/i.test(query) || /RETURNING/i.test(query)) {
      const rows = st.all(...args);
      return { toArray: () => rows, rowsRead: rows.length, rowsWritten: /RETURNING/i.test(query) ? rows.length : 0 };
    }
    const r = st.run(...args);
    return { toArray: () => [], rowsRead: 0, rowsWritten: Number(r.changes) };
  }
  transaction<T>(fn: () => T): T {
    const sp = `sp${this.depth++}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const r = fn();
      this.db.exec(`RELEASE ${sp}`);
      return r;
    } catch (e) {
      this.db.exec(`ROLLBACK TO ${sp}`);
      this.db.exec(`RELEASE ${sp}`);
      throw e;
    } finally {
      this.depth--;
    }
  }
}

/** Just enough of R2Bucket for DoStorage (put, ranged get, delete, list) plus operation counters. */
export class MemR2 {
  objs = new Map<string, { b: Uint8Array; t: Date }>();
  ops = { a: 0, b: 0 };
  async put(key: string, bytes: Uint8Array) {
    this.ops.a++;
    this.objs.set(key, { b: bytes.slice(), t: new Date() });
    return {} as any;
  }
  async get(key: string, o?: { range?: { offset: number; length: number } }) {
    this.ops.b++;
    const x = this.objs.get(key);
    if (!x) return null;
    const b = o?.range ? x.b.subarray(o.range.offset, o.range.offset + o.range.length) : x.b;
    return { arrayBuffer: async () => b.slice().buffer, size: x.b.length } as any;
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objs.delete(k);
  }
  async list(o: { prefix?: string }) {
    this.ops.a++;
    const objects = [...this.objs].filter(([k]) => k.startsWith(o.prefix ?? "")).map(([key, x]) => ({ key, uploaded: x.t }));
    return { objects, truncated: false } as any;
  }
}
