// Node test host for the DO storage: node:sqlite behind the Sql interface, nested transactions via
// savepoints (like ctx.storage.transactionSync). Rows read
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
