// Annotations storage: one SQLite table in the site's object, written only on edit.
// The version (a counter bumped by every change) joins the overview etag, so an edited note is never answered
// `same`. Platform-neutral over the tiny Sql surface of tokens.ts: a Node/Rust host can reuse the schema.
import type { Sql } from "./tokens.ts";
import { NoteError, NOTES_MAX, NOTES_PER_DAY, mayWrite, type Audience, type Note, type NoteInput, type NotePatch, type Writer } from "../../core/notes.ts";
import { cut } from "../../core/text.ts";

const iso = (ms: number) => new Date(ms).toISOString();
const notFound = (id: number) => new NoteError(404, "not_found", `No note ${id}.`, "List the notes (GET /api/v1/annotations, or the annotations tool) for their ids.");

export class NoteStore {
  #sql: Sql;
  #ver: number | null = null;
  constructor(sql: Sql) {
    this.#sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, time TEXT, text TEXT NOT NULL, url TEXT,
      author TEXT NOT NULL, by TEXT NOT NULL, token_id TEXT, visibility TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS notes_date ON notes (date)");
    sql.exec("CREATE TABLE IF NOT EXISTS notes_ver (k INTEGER PRIMARY KEY, v INTEGER NOT NULL)");
  }
  /** 0: no note was ever written (the etag stays as before) */
  version(): number {
    return (this.#ver ??= (this.#sql.exec("SELECT v FROM notes_ver WHERE k = 0").toArray()[0]?.v as number) ?? 0);
  }
  #bump() {
    const v = this.version() + 1;
    this.#sql.exec("INSERT INTO notes_ver (k, v) VALUES (0, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", v);
    this.#ver = v;
  }
  /** forget the cached version (after a failed write, or a wake) */
  reset() {
    this.#ver = null;
  }

  list(from: string, to: string, aud: Audience): Note[] {
    if (!this.version()) return [];
    const rows = this.#sql.exec(`SELECT * FROM notes WHERE date >= ? AND date <= ?${aud === "public" ? " AND visibility = 'public'" : ""} ORDER BY date, time, id`, from, to).toArray();
    return rows.map(out);
  }
  #row(id: number) {
    return this.#sql.exec("SELECT * FROM notes WHERE id = ?", id).toArray()[0] ?? null;
  }
  create(n: NoteInput, w: Writer, nowMs: number): { note: Note; duplicate?: boolean } {
    const e = mayWrite(w, null, n);
    if (e) throw e;
    // the same text on the same day: an agent's retry, not a second event
    const dup = this.#sql.exec("SELECT * FROM notes WHERE date = ? AND text = ?", n.date, n.text).toArray()[0];
    if (dup) return { note: out(dup), duplicate: true };
    const c = this.#sql.exec("SELECT COUNT(*) AS n, SUM(date = ?) AS d FROM notes", n.date).toArray()[0] as { n: number; d: number | null };
    if ((c.d ?? 0) >= NOTES_PER_DAY) throw new NoteError(429, "too_many", `${n.date} already has ${NOTES_PER_DAY} notes.`, "One note per event: update an existing note instead.");
    if (c.n >= NOTES_MAX) throw new NoteError(429, "too_many", `This site has ${NOTES_MAX} notes.`, "Delete old ones first.");
    const r = this.#sql.exec(`INSERT INTO notes (date, time, text, url, author, by, token_id, visibility, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      n.date, n.time, n.text, n.url, cut(w.author, 64), w.by, w.tokenId, n.visibility, nowMs, nowMs).toArray()[0];
    this.#bump();
    return { note: out(r) };
  }
  update(id: number, p: NotePatch, w: Writer, nowMs: number): Note {
    const r = this.#row(id);
    if (!r) throw notFound(id);
    const e = mayWrite(w, r as { token_id: string | null }, p);
    if (e) throw e;
    const next = { ...r, ...p } as Record<string, unknown>;
    if (p.date && p.date !== r.date) {
      const d = this.#sql.exec("SELECT COUNT(*) AS n FROM notes WHERE date = ?", p.date).toArray()[0].n as number;
      if (d >= NOTES_PER_DAY) throw new NoteError(429, "too_many", `${p.date} already has ${NOTES_PER_DAY} notes.`, "One note per event.");
    }
    const u = this.#sql.exec("UPDATE notes SET date = ?, time = ?, text = ?, url = ?, visibility = ?, updated = ? WHERE id = ? RETURNING *",
      next.date, next.time ?? null, next.text, next.url ?? null, next.visibility, nowMs, id).toArray()[0];
    this.#bump();
    return out(u);
  }
  remove(id: number, w: Writer): void {
    const r = this.#row(id);
    if (!r) throw notFound(id);
    const e = mayWrite(w, r as { token_id: string | null }, {});
    if (e) throw e;
    this.#sql.exec("DELETE FROM notes WHERE id = ?", id);
    this.#bump();
  }
}

function out(r: Record<string, unknown>): Note {
  return {
    id: r.id as number, date: r.date as string, ...(r.time ? { time: r.time as string } : {}), text: r.text as string, ...(r.url ? { url: r.url as string } : {}),
    author: r.author as string, by: r.by as Note["by"], visibility: r.visibility as Note["visibility"], created: iso(r.created as number), updated: iso(r.updated as number),
  };
}
