import type { Adapter, Dim, ListPage, Overview, Query, Realtime, Config, Note, NoteEdit, AgentPage } from "./contract.ts";

/** The adapter in use: the fixture one when a fixture script set it (spikes/dashboard-design), else the HTTP API. */
export function adapter(): Adapter & { peek?(q: Query): Overview | null; setSite?(s: string): void } {
  const fx = (window as unknown as { humbleFixture?: Adapter }).humbleFixture;
  const a = fx ?? http(new URL("./api/v1/", location.href).href);
  (window as unknown as { humbleApi: Adapter }).humbleApi = a; // the differential drives it (scripts/v1-browser.mjs)
  return a;
}

/** the cache key of an overview: the site (?site=, "" = the Worker's first) and the query; index.html computes
 * the same string for the early request */
export const keyOf = (q: Query, site = "") => JSON.stringify([site, (q.period === "custom" ? `${q.from}..${q.to}` : q.period) + (q.granularity ? "/" + q.granularity : ""), q.filters.map((f) => [f.dim, f.value])]);
/** the request body of a view: a preset period, or from/to for a custom range */
export const viewBody = (q: Query) => ({ ...(q.period === "custom" ? { from: q.from, to: q.to } : { period: q.period }), ...(q.granularity ? { granularity: q.granularity } : {}), filters: q.filters });

type Answer = Overview & { etag?: string; same?: boolean; config?: Config; realtime?: Realtime };
interface Boot { key: string; data: Promise<Answer | { status: number }> }

const KEY = "humble-token";
/** no key, or one that does not work (HTTP 401): the dashboard shows the key form instead of an error */
export class NeedKey extends Error {}

const STORE = "humble-ov2:"; // v2: the v0.5 overview (channel and host lists); v0.4 copies are left to expire
const MAX_KEPT = 24;

/**
 * HTTP adapter for the API v1 (CONTRACT.md; src/core/v1.ts on the server). Each overview is kept in localStorage
 * with its etag; the next request for the same view sends the etag, and the server answers {same: true} when
 * nothing it reads changed (one small request on a warm load). The overview also carries the config and the
 * first realtime numbers, so a cold load is one request; index.html starts that request before the JS runs.
 */
export function http(base: string): Adapter & { peek(q: Query): Overview | null; load(q: Query): Promise<Overview>; setSite(s: string): void } {
  const u = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("token")) {
    localStorage.setItem(KEY, hash.get("token")!);
    history.replaceState(null, "", location.pathname + location.search);
  }
  // the owner link pasted into a tab that already shows this dashboard changes only the hash: load it like a new visit
  addEventListener("hashchange", () => { if (new URLSearchParams(location.hash.slice(1)).get("token")) location.reload(); });
  let token = localStorage.getItem(KEY);
  const now = u.get("now") ? +u.get("now")! : undefined; // test mode: the server's clock for this page
  let site = u.get("site") || undefined; // a Worker with several sites (SITES); default: the first one
  const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) };
  const fail = (status: number) => {
    if (status !== 401) return new Error(`The analytics API answered HTTP ${status}.`);
    // the key stopped working: forget it (unless another tab stored a new one) and the views it opened
    if (token && localStorage.getItem(KEY) === token) {
      localStorage.removeItem(KEY);
      for (const x of Object.keys(localStorage)) if (x.startsWith(STORE)) localStorage.removeItem(x);
    }
    return new NeedKey(token ? "The saved key does not work." : "This dashboard is private.");
  };
  const req = async <T>(path: string, body?: unknown): Promise<T> => {
    const qs = new URLSearchParams();
    if (body === undefined && site) qs.set("site", site);
    if (body === undefined && now !== undefined) qs.set("now", String(now));
    const r = await fetch(base + path + (qs.size ? "?" + qs : ""), body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify({ ...(body as object), site, now }) });
    if (!r.ok) throw fail(r.status);
    return r.json();
  };

  let config: Config | undefined;
  let waitConfig: ((c: Config) => void) | null = null;
  const configP = new Promise<Config>((res) => (waitConfig = res));
  let rider: { rt: Realtime; at: number } | null = null;
  const take = (a: Answer) => {
    if (a.config && !config) { config = a.config; waitConfig?.(a.config); }
    if (a.realtime) rider = { rt: a.realtime, at: Date.now() };
  };

  const read = (k: string): { etag: string; data: Overview } | null => {
    try { return JSON.parse(localStorage.getItem(STORE + k) || "null"); } catch { return null; }
  };
  const write = (k: string, etag: string, data: Overview) => {
    try {
      localStorage.setItem(STORE + k, JSON.stringify({ etag, data, t: Date.now() }));
      const keys = Object.keys(localStorage).filter((x) => x.startsWith(STORE));
      if (keys.length > MAX_KEPT) {
        const old = keys.map((x) => [x, JSON.parse(localStorage.getItem(x)!).t as number] as const).sort((a, b) => a[1] - b[1]);
        for (const [x] of old.slice(0, keys.length - MAX_KEPT)) localStorage.removeItem(x);
      }
    } catch { /* full or private mode: no cache */ }
  };
  const strip = (a: Answer): Overview => {
    const { etag: _e, same: _s, config: _c, realtime: _r, stats: _st, ...o } = a as Answer & { stats?: unknown };
    // the first-run flag belongs to this site's answer (kept with it; it only turns off when data arrives, which changes the etag)
    return (a.config?.no_data_yet ? { ...o, no_data_yet: true } : o) as Overview;
  };
  let first = true;
  let firstDone: Promise<unknown> | null = null; // realtime() waits for the first overview's rider instead of a request

  return {
    config: async () => config ?? (first ? configP : req<Config>("config")),
    peek: (q) => read(keyOf(q, site))?.data ?? null,
    /** the site switcher: later calls go to this site ("" = the default) */
    setSite(s: string) { site = s || undefined; rider = null; },
    overview(q: Query) {
      const p = this.load(q);
      if (first && !firstDone) firstDone = p.catch(() => {});
      return p;
    },
    async load(q: Query): Promise<Overview> {
      const k = keyOf(q, site), held = read(k);
      const boot = (window as unknown as { __boot?: Boot }).__boot;
      let a: Answer;
      if (boot && boot.key === k) {
        (window as unknown as { __boot?: Boot }).__boot = undefined;
        const b = await boot.data;
        if ("status" in b && !("range" in b) && !("same" in b)) throw fail(b.status);
        a = b as Answer;
      } else a = await req<Answer>("overview", { ...viewBody(q), rt: first, have: held?.etag ?? null });
      first = false;
      take(a);
      if (!config) req<Config>("config").then((c) => { config = c; waitConfig?.(c); }, () => {});
      // the agents ride outside the etag (side tables): a `same` answer still brings fresh ones
      if (a.same && held) return a.agents !== undefined ? { ...held.data, agents: a.agents } : held.data;
      if (a.same) return this.load(q); // the cache entry vanished meanwhile: ask again without the etag
      const o = strip(a);
      if (a.etag) write(k, a.etag, o);
      return o;
    },
    agentPages: (q: Query, agent: string, limit: number) => req<{ rows: AgentPage[]; total: number }>("list", { ...viewBody(q), dim: "agent_page", agent, limit }),
    list: (q: Query, dim: Dim, opts) => req<ListPage>("list", { ...viewBody(q), dim, limit: opts.limit, search: opts.search ?? "", ...(opts.channel ? { channel: opts.channel } : {}) }),
    async annotate(q: Query, id: number | null, edit: NoteEdit | null): Promise<Note | null> {
      const u = base + "annotations" + (id ? "/" + id : "") + (site ? "?site=" + encodeURIComponent(site) : "");
      const method = id === null ? "POST" : edit ? "PATCH" : "DELETE";
      const r = await fetch(u, { method, headers, ...(edit ? { body: JSON.stringify(edit) } : {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message ?? `The analytics API answered HTTP ${r.status}.`);
      const note: Note | null = edit ? j.annotation : null;
      // the kept copy of this view: patched so a reload draws it at once (its etag is stale, so the server sends the rest)
      const k = keyOf(q, site), held = read(k);
      if (held) {
        const rest = (held.data.annotations ?? []).filter((n) => n.id !== (id ?? note?.id));
        const keep = note && note.date >= held.data.range.from && note.date <= held.data.range.to;
        held.data.annotations = (keep ? [...rest, note!] : rest).sort((a, b) => (a.date + (a.time ?? "") + a.id).localeCompare(b.date + (b.time ?? "") + b.id));
        write(k, held.etag + "~", held.data);
      }
      return note;
    },
    /** the key form: true and stored if the API accepts the key, false if it does not; throws when the API does not answer */
    async signIn(key: string) {
      if (!/^[\x21-\x7e]+$/.test(key)) return false; // not sendable in a header, so not a key
      const auth = { authorization: "Bearer " + key };
      const r = await fetch(new URL("../auth", base), { headers: auth });
      if (r.status === 401) return false;
      if (!r.ok) throw fail(r.status);
      token = key;
      Object.assign(headers, auth);
      try { localStorage.setItem(KEY, key); } catch { /* storage off: the key lasts as long as this page */ }
      return true;
    },
    async realtime() {
      if (firstDone) { await firstDone; firstDone = null; }
      if (rider && Date.now() - rider.at < 10_000) { const r = rider.rt; rider = null; return r; }
      rider = null;
      return req<Realtime>("realtime");
    },
  };
}
