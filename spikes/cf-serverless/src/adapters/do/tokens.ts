// Read-only tokens of one install (v0.5): one row per token in the SQLite of a dedicated
// object (`~install`, a SiteLogDO instance that never becomes a site log: `~` is not a hostname character).
// Only SHA-256 hashes are stored; the token itself is shown once, at creation. Revoked rows stay (revoked_at)
// so `list` can show them. Platform-neutral over a tiny SQL surface, so a Node/Rust host can reuse the schema.
export interface Sql {
  exec(q: string, ...args: unknown[]): { toArray(): Record<string, unknown>[] };
}

/** read: the aggregates (v1 API, MCP); raw: those plus the raw day files, granted explicitly by the owner */
export type TokenScope = "read" | "raw";
export const TOKEN_SCOPES: readonly TokenScope[] = ["read", "raw"];
export interface TokenInfo { id: string; name: string; scope: TokenScope; created: string; revoked: string | null; last_used: string | null }

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const LAST_USED_EVERY_MS = 3_600_000; // at most one write per token per hour for last_used

export class TokenStore {
  #sql: Sql;
  constructor(sql: Sql) {
    this.#sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      scope TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER, last_used INTEGER) WITHOUT ROWID`);
  }
  create(id: string, hash: string, name: string, nowMs: number, scope: TokenScope = "read"): TokenInfo {
    if (!/^[a-z0-9]{8}$/.test(id) || !/^[0-9a-f]{64}$/.test(hash) || !TOKEN_SCOPES.includes(scope)) throw new Error("bad token row");
    this.#sql.exec("INSERT INTO tokens (id, hash, name, scope, created) VALUES (?, ?, ?, ?, ?)", id, hash, name.slice(0, 64), scope, nowMs);
    return { id, name: name.slice(0, 64), scope, created: iso(nowMs)!, revoked: null, last_used: null };
  }
  /** the live token with this hash, or null; touches last_used (hourly at most). Unknown scopes read as "read". */
  check(hash: string, nowMs: number): { id: string; name: string; scope: TokenScope } | null {
    const r = this.#sql.exec("SELECT id, name, scope, revoked, last_used FROM tokens WHERE hash = ?", hash).toArray()[0];
    if (!r || r.revoked) return null;
    if (!r.last_used || nowMs - (r.last_used as number) > LAST_USED_EVERY_MS) this.#sql.exec("UPDATE tokens SET last_used = ? WHERE id = ?", nowMs, r.id);
    return { id: r.id as string, name: r.name as string, scope: r.scope === "raw" ? "raw" : "read" };
  }
  list(): TokenInfo[] {
    return this.#sql.exec("SELECT id, name, scope, created, revoked, last_used FROM tokens ORDER BY created").toArray().map((r) => ({
      id: r.id as string, name: r.name as string, scope: (r.scope === "raw" ? "raw" : "read") as TokenScope, created: iso(r.created as number)!, revoked: iso(r.revoked as number), last_used: iso(r.last_used as number),
    }));
  }
  /** true if a live token was revoked now */
  revoke(id: string, nowMs: number): boolean {
    const r = this.#sql.exec("SELECT revoked FROM tokens WHERE id = ?", id).toArray()[0];
    if (!r || r.revoked) return false;
    this.#sql.exec("UPDATE tokens SET revoked = ? WHERE id = ?", nowMs, id);
    return true;
  }
}
