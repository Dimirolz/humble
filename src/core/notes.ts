// Annotations: short dated notes on a site's timeline ("post X published", "hit HN",
// "newsletter sent"), written by the owner or by the owner's agent, shown as quiet markers on the dashboard chart.
// Here: validation, the wire shape, the access rules and the two MCP tools. Storage: one SQLite table in the
// site's Durable Object (src/adapters/do/notes.ts); rows change only on edit.
//
// Access (docs/API.md "Annotations"):
//   - read: the owner key, a read token and an annotate token see every note; without a key (a public dashboard)
//     only `public` notes are visible;
//   - write: the owner key, or a token with scope `annotate`. An annotate token writes `private` notes only and
//     changes or deletes only its own notes; the owner changes any note and alone makes a note `public`.
import { isDate, addDays, localDate } from "./v1.ts";

export type Visibility = "private" | "public";
/** who wrote a note: the dashboard owner, or an agent (a token, or the owner key through MCP) */
export type By = "owner" | "agent";
export interface Note {
  id: number;
  date: string;          // local date in the site's time zone, YYYY-MM-DD
  time?: string;         // optional local time HH:MM (the hour marker on a one-day chart)
  text: string;
  url?: string;
  author: string;        // "owner", or the token's name (e.g. "claude")
  by: By;
  visibility: Visibility;
  created: string;       // ISO UTC
  updated: string;
}
/** the writer of a request: who, and what it may do */
export interface Writer { by: By; author: string; owner: boolean; tokenId: string | null }
/** who reads: "key" = any valid key (owner, read, annotate); "public" = no key on a public dashboard */
export type Audience = "key" | "public";

export const NOTE_TEXT_MAX = 280;
export const NOTE_URL_MAX = 500;
/** spam guards: notes per local day, and per site */
export const NOTES_PER_DAY = 10;
export const NOTES_MAX = 5000;

export class NoteError extends Error {
  // plain fields, not parameter properties: Node runs this file with type stripping only (the tests)
  status: number; code: string; hint: string;
  constructor(status: number, code: string, message: string, hint: string) {
    super(message);
    this.status = status; this.code = code; this.hint = hint;
  }
  toJSON() {
    return { error: this.code, code: this.code, message: this.message, hint: this.hint };
  }
}
const bad = (m: string, h: string) => new NoteError(400, "bad_argument", m, h);

export interface NoteInput { date: string; time: string | null; text: string; url: string | null; visibility: Visibility }
export type NotePatch = Partial<NoteInput>;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** a link that has a host. It is stored as written: a plain rule, so that every target can follow it (core/app/src/notes.rs) */
const LINK_RE = /^https?:\/\/(?:[^\s\/?#\\]*@)?[^\s\/?#\\@:][^\s\/?#\\@]*(?=[\/?#]|$)/i;
const VIS = ["private", "public"];

function text(v: unknown): string {
  if (typeof v !== "string") throw bad("text must be a string.", `A short note, at most ${NOTE_TEXT_MAX} characters, e.g. "Posted to Hacker News".`);
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) throw bad("text is empty.", "Say what happened, e.g. \"Newsletter sent\".");
  if ([...t].length > NOTE_TEXT_MAX) throw bad(`text is longer than ${NOTE_TEXT_MAX} characters.`, "Keep it to one line; put details behind url.");
  return t;
}
function url(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || v.length > NOTE_URL_MAX) throw bad(`url must be a string of at most ${NOTE_URL_MAX} characters.`, "An http(s) link, e.g. the HN thread.");
  const s = v.trim(), scheme = /^[a-z][a-z0-9+.-]*(?=:)/i.exec(s)?.[0].toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") throw bad("url must be http(s).", "An absolute http(s) URL.");
  if (!LINK_RE.test(s)) throw bad(`url ${JSON.stringify(v)} is not a URL.`, "An absolute http(s) URL.");
  return s;
}
function date(v: unknown, today: string): string {
  if (!isDate(v)) throw bad(`date ${JSON.stringify(v)} is not a local date.`, `YYYY-MM-DD in the site's time zone, e.g. "${today}".`);
  if (v > addDays(today, 366)) throw bad(`date ${v} is more than a year ahead.`, `Today is ${today}.`);
  return v;
}
function time(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !TIME_RE.test(v)) throw bad(`time ${JSON.stringify(v)} is not HH:MM.`, "A local time, e.g. \"14:30\", or leave it out.");
  return v;
}
function vis(v: unknown, def: Visibility): Visibility {
  if (v === undefined || v === null) return def;
  if (!VIS.includes(v as string)) throw bad(`visibility ${JSON.stringify(v)} is not one of private, public.`, "private (default: only keys see it) or public (also the public dashboard).");
  return v as Visibility;
}

const KNOWN = new Set(["site", "date", "time", "text", "url", "visibility", "now", "id"]);
function obj(b: unknown): Record<string, unknown> {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("The body must be a JSON object.", "Example: {\"date\": \"2026-11-12\", \"text\": \"Posted to Hacker News\"}.");
  const o = b as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (extra.length) throw bad(`Unknown field ${extra[0]}.`, "Fields: date, time, text, url, visibility.");
  return o;
}

/** a new note's fields (POST); `today` is the site's local date */
export function parseNote(b: unknown, today: string): NoteInput {
  const o = obj(b);
  if (o.date === undefined) throw bad("date is required.", `The local date of the event, e.g. "${today}".`);
  return { date: date(o.date, today), time: time(o.time), text: text(o.text), url: url(o.url), visibility: vis(o.visibility, "private") };
}
/** the changed fields of a note (PATCH): only the fields sent; url/time null clears them */
export function parsePatch(b: unknown, today: string): NotePatch {
  const o = obj(b), p: NotePatch = {};
  if (o.date !== undefined) p.date = date(o.date, today);
  if (o.time !== undefined) p.time = time(o.time);
  if (o.text !== undefined) p.text = text(o.text);
  if (o.url !== undefined) p.url = url(o.url);
  if (o.visibility !== undefined) p.visibility = vis(o.visibility, "private");
  if (!Object.keys(p).length) throw bad("Nothing to change.", "Send one or more of date, time, text, url, visibility.");
  return p;
}
/** a list range: from/to local dates (inclusive); default: everything */
export function parseRange(from: unknown, to: unknown): { from: string; to: string } {
  const f = from ?? "2000-01-01", t = to ?? "2099-12-31";
  if (!isDate(f) || !isDate(t) || f > t) throw bad("from/to must be local dates YYYY-MM-DD with from <= to.", "Or leave them out for every note.");
  return { from: f, to: t };
}

/** may this writer set `visibility: public` / change this note? (null: yes; else the error) */
export function mayWrite(w: Writer, n: { token_id: string | null } | null, p: { visibility?: Visibility }): NoteError | null {
  if (p.visibility === "public" && !w.owner) return new NoteError(403, "owner_only", "Only the owner can make a note public.", "Write it as private; the owner can publish it from the dashboard.");
  if (n && !w.owner && n.token_id !== w.tokenId) return new NoteError(403, "not_yours", "This token can change only the notes it wrote.", "List notes with the annotations tool; the owner edits the others.");
  return null;
}

// ------------------------------------------------------------------------------------------- MCP

const siteProp = { type: "string", description: "Site hostname. Optional when the install has one site." };
export const NOTE_TOOLS = [
  { name: "annotations", title: "Annotations (list)", description: "The notes on the site's timeline (who wrote each: owner or agent). Check them before you annotate, so one event gets one note.",
    inputSchema: { type: "object", properties: { site: siteProp, from: { type: "string", description: "local date YYYY-MM-DD; default: 90 days ago" }, to: { type: "string", description: "local date YYYY-MM-DD; default: today" } } },
    annotations: { readOnlyHint: true } },
  { name: "annotate", title: "Annotate the timeline", description: "Create, update or delete a note on the dashboard chart. Only with evidence: when traffic spikes or drops, first find the cause (list by ref_host, path, utm_campaign for that day vs the days before), then write ONE short note naming the cause, e.g. \"Hacker News front page: /posts/x/ (2.1k visitors)\". Never guess, never one note per hour, no duplicates (call annotations first). Notes are private unless the owner publishes them.",
    inputSchema: { type: "object", properties: {
      site: siteProp,
      action: { type: "string", enum: ["create", "update", "delete"], default: "create" },
      id: { type: "integer", description: "update / delete: the note's id (from annotations)" },
      date: { type: "string", description: "local date YYYY-MM-DD of the event (create: required)" },
      time: { type: "string", description: "optional local time HH:MM" },
      text: { type: "string", description: `the note, at most ${NOTE_TEXT_MAX} characters (create: required)` },
      url: { type: "string", description: "optional http(s) link: the post, the HN thread, the campaign" } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
];

/** what an MCP host provides for the note tools (the Cloudflare one forwards to the site's DO) */
export interface NoteBackend {
  list(site: string, from: string, to: string): Promise<Note[]>;
  create(site: string, n: NoteInput): Promise<{ note: Note; duplicate?: boolean }>;
  update(site: string, id: number, p: NotePatch): Promise<Note>;
  remove(site: string, id: number): Promise<void>;
}

/** the note tools; `canWrite`: the key may annotate (owner or scope annotate). Throws NoteError for bad calls. */
export async function callNoteTool(name: string, a: Record<string, unknown>, site: string, tz: string, nowUs: number, nb: NoteBackend, canWrite: boolean): Promise<unknown> {
  const today = localDate(nowUs, tz);
  if (name === "annotations") {
    const r = parseRange(a.from ?? addDays(today, -89), a.to ?? today);
    const notes = await nb.list(site, r.from, r.to);
    return { site, tz, from: r.from, to: r.to, annotations: notes };
  }
  if (!canWrite) throw new NoteError(403, "read_only", "This key can read but not annotate.", "Ask the owner for a token with scope annotate: `node ~/humble/cli/humble.mjs token create --scope annotate` (or POST /api/tokens {\"scope\": \"annotate\"}).");
  const action = a.action ?? "create";
  const { action: _a, site: _s, id, ...fields } = a;
  if (action === "create") {
    const r = await nb.create(site, parseNote(fields, today));
    return { site, ...(r.duplicate ? { duplicate: true, message: "The same note already exists on that date; nothing was added." } : { created: true }), annotation: r.note };
  }
  if (action !== "update" && action !== "delete") throw bad(`action ${JSON.stringify(action)} is not create, update or delete.`, "Default: create.");
  if (!Number.isInteger(id) || (id as number) <= 0) throw bad(`${action} needs id (an integer).`, "The annotations tool lists the ids.");
  if (action === "delete") {
    await nb.remove(site, id as number);
    return { site, id, deleted: true };
  }
  return { site, updated: true, annotation: await nb.update(site, id as number, parsePatch(fields, today)) };
}
