// The Worker and its objects inside this Node process, on node:sqlite: for tests that must stop it at an exact point or
// move its clock. HTTP, wrangler and workerd are left out; the code of src/ is the real one.
//   const w = await local({ SITES: "a.test" });  const r = await w.fetch("/api/v1/...", init);
// Rows read are the rows a statement returns: node:sqlite does not count the ones it passes over.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(s, c, next) { return s === "cloudflare:workers" ? { url: "stub:workers", format: "module", shortCircuit: true } : next(s, c); },
  load(url, c, next) {
    if (url === "stub:workers") return { format: "module", shortCircuit: true, source: "export class RpcTarget {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" };
    if (url.endsWith(".wasm")) return { format: "module", shortCircuit: true, source: `import { readFileSync } from "node:fs"; export default new WebAssembly.Module(readFileSync(${JSON.stringify(fileURLToPath(url))}));` };
    return next(url, c);
  },
});
process.removeAllListeners("warning");

/** ctx.storage of one object. `hook(point, detail)` is called before every statement and around a transaction; what it
 *  throws is what a stop at that moment does: the open transaction is undone */
export class Storage {
  hook = null;
  alarm = null;
  #depth = 0;
  #st = new Map();
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA synchronous = OFF"); // a stop of the process is what is tested, not one of the machine
    this.db.exec("CREATE TABLE IF NOT EXISTS _alarm (t INTEGER)");
    this.alarm = this.db.prepare("SELECT t FROM _alarm").get()?.t ?? null;
    const self = this;
    this.sql = {
      get databaseSize() { const p = (k) => self.db.prepare("PRAGMA " + k).get(); return p("page_count").page_count * p("page_size").page_size; },
      exec(q, ...b) {
        self.hook?.("sql", q);
        let s = self.#st.get(q);
        if (!s) self.#st.set(q, (s = self.db.prepare(q)));
        // workerd hands blobs out as ArrayBuffers
        if (/^\s*(SELECT|WITH|PRAGMA)|RETURNING/i.test(q)) { const rows = s.all(...b).map((r) => { for (const k in r) if (r[k] instanceof Uint8Array) r[k] = r[k].slice().buffer; return r; }); return { toArray: () => rows, rowsRead: rows.length, rowsWritten: /RETURNING/i.test(q) ? rows.length : 0 }; }
        const n = Number(s.run(...b.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x))).changes);
        return { toArray: () => [], rowsRead: 0, rowsWritten: n };
      },
    };
  }
  transactionSync(f) {
    const sp = "s" + this.#depth++;
    this.db.exec("SAVEPOINT " + sp);
    try { const r = f(); this.hook?.("commit", sp); this.db.exec("RELEASE " + sp); return r; }
    catch (e) { this.db.exec(`ROLLBACK TO ${sp}`); this.db.exec(`RELEASE ${sp}`); throw e; } finally { this.#depth--; }
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(t) { this.hook?.("alarm", t); this.#keep(t); }
  async deleteAlarm() { this.#keep(null); }
  #keep(t) { this.alarm = t; this.db.exec("DELETE FROM _alarm"); if (t !== null) this.db.prepare("INSERT INTO _alarm VALUES (?)").run(Math.floor(t)); }
}

/** `main`: the Worker's entry file, this checkout's unless said otherwise. `dir`: a folder for the databases (none: memory) */
export async function local(vars = {}, { main = new URL("../src/adapters/cloudflare/worker.ts", import.meta.url), dir } = {}) {
  const mod = await import(main instanceof URL ? main.href : pathToFileURL(main).href);
  if (dir) mkdirSync(dir, { recursive: true });
  const env = { FLUSH_MS: "1", TZ: "UTC", PUBLIC_DASHBOARD: "true", PREFIX: "/_a", DASHBOARD_TOKEN: "test-token", TEST_MODE: "1", ...vars };
  const disks = new Map(), objects = new Map(), waits = [];
  const disk = (name) => disks.get(name) ?? disks.set(name, new Storage(dir ? `${dir}/${encodeURIComponent(name)}.sqlite` : ":memory:")).get(name);
  const object = (name) => {
    let o = objects.get(name);
    if (!o) objects.set(name, (o = new mod.SiteLogDO({ storage: disk(name), waitUntil: (p) => waits.push(p), id: { name } }, env)));
    return o;
  };
  env.SITELOG = {
    idFromName: (n) => n,
    get: (n) => new Proxy({}, { get: (_, k) => (k === "then" ? undefined : async (...a) => structuredClone(await object(n)[k](...structuredClone(a)))) }),
  };
  env.ASSETS = { fetch: async () => new Response("no", { status: 404 }) };
  const w = {
    env, disk, object,
    fetch: (path, { cf, ...init } = {}) => {
      const req = new Request("https://x.test/_a" + path, init);
      if (cf) Object.defineProperty(req, "cf", { value: cf });
      return mod.default.fetch(req, env, { waitUntil: (p) => waits.push(p) });
    },
    /** as the owner; the answer's JSON */
    async call(path, body, init = {}) {
      const r = await w.fetch(path, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), ...init, headers: { authorization: "Bearer test-token", ...init.headers } });
      const t = await r.text();
      if (!r.ok) throw new Error(`${path}: ${r.status} ${t.slice(0, 300)}`);
      return t && JSON.parse(t);
    },
    /** the objects lose their memory, as after a pause or a crash; what is on disk stays */
    sleep: (name) => (name ? objects.delete(name) : objects.clear()),
    async alarm(name) { const d = disk(name); d.alarm = null; d.db.exec("DELETE FROM _alarm"); await object(name).alarm(); return d.alarm; },
    settle: () => Promise.allSettled(waits.splice(0)),
  };
  return w;
}
