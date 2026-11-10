// The browser-compute data layer (v0.2-v0.4; `node scripts/build-dashboard.mjs --compute browser`): the
// Wasm core runs here over the normalized cache (store.ts): one bundle request syncs the manifest diff
// and log tail, then only missing column chunks (batched POST /api/read) and filter-set blocks
// (POST /api/fx) are fetched. For targets without a Durable Object; not the Cloudflare default.
import { Core } from "../src/core/wasm.ts";
import type { Query } from "../src/core/engine.ts";
import { Store } from "./store.ts";
import type { Backend, TestOpts, ViewReply } from "./backend.ts";

const DAY = 86_400_000_000;

export function localBackend(token: string, onSync: (s: Store | null) => void): Backend & { server: boolean } {
  let tok = token;
  let store = new Store(".", tok);
  let corePromise: Promise<Core> | null = null;
  const loadCore = () => (corePromise ??= WebAssembly.compileStreaming(fetch("hbcore.wasm")).then((m) => Core.load(m)));
  const kb = (n: number) => (n / 1024).toFixed(0) + " KiB";

  async function browserQueries(qs: Query[], opts: TestOpts = {}) {
    const core = await loadCore();
    const s = opts.cache === false ? new Store(".", tok, { persist: false, core }) : store;
    if (opts.batch !== undefined) s.setBatch(opts.batch);
    if (opts.cold) await s.reset();
    const m0 = { ...s.meter };
    const out: any[] = [];
    const t0 = performance.now();
    const bySite = new Map<string, Query[]>();
    for (const q of qs) (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(q);
    const stats: any[] = [];
    for (const [site, group] of bySite) {
      await s.sync(site, Math.floor(Math.min(...group.map((q) => q.from)) / DAY));
      const r = await s.query(core, group, { useRollups: opts.useRollups ?? true, results: opts.results });
      out.push(...r.results);
      stats.push(r.stats);
    }
    const meter = Object.fromEntries(Object.entries(s.meter).map(([k, v]) => [k, v - (m0 as any)[k]]));
    return { results: qs.map((q) => out.find((r) => r.id === q.id)), meter, ms: performance.now() - t0, stats };
  }

  const be = {
    mode: "browser" as const,
    /** "compute on the server" checkbox: the same queries to POST /api/query */
    server: false,
    setToken(t: string) {
      tok = t;
      store = new Store(".", tok);
    },
    async view(qs: Query[], o: { rt?: boolean; now?: number; quiet?: boolean }): Promise<ViewReply> {
      const t0 = performance.now();
      const site = qs[0].site;
      let changed = true;
      let rt: ViewReply["rt"];
      if (o.rt) {
        // the realtime poll: a diff sync (usually just the tail), realtime computed here
        const core = await loadCore();
        changed = await store.sync(site, Math.floor(Math.min(...qs.map((q) => q.from)) / DAY));
        const now = o.now ?? Date.now() * 1000;
        const base = { site, from: now - 300_000_000, to: now + 60_000_000, tz: "UTC" };
        const r = await store.query(core, [{ ...base, id: "totals" }, { ...base, id: "pages", group_by: "path", limit: 5 }], { window: true });
        rt = { totals: r.results[0].rows[0], pages: r.results[1].rows };
        if (o.quiet) return { results: [], rt, changed, how: "" };
      }
      if (be.server) {
        const r = await fetch("api/query", { method: "POST", headers: tok ? { authorization: "Bearer " + tok } : {}, body: JSON.stringify({ queries: qs }) });
        if (r.status === 401) throw new Error("unauthorized");
        if (!r.ok) throw new Error(await r.text());
        const j = await r.json();
        return { results: j.results, rt, changed, how: `computed by the server: ${Math.round(performance.now() - t0)} ms` };
      }
      onSync(store);
      const r = await browserQueries(qs);
      onSync(null);
      return {
        results: r.results, rt, changed,
        how: `computed in this browser: ${kb(r.meter.bytes)} downloaded in ${r.meter.requests} requests, ${kb(r.meter.idbBytes)} from IndexedDB, ${kb(r.meter.memBytes)} from memory, ${r.meter.resultHits}/${qs.length} cached results, ${Math.round(r.ms)} ms`,
      };
    },
    async anchor(site: string) {
      await store.sync(site, -1e6);
      const rows = store.rowsOf(site);
      let newest = 0;
      for (const r of rows) for (const g of r.segs) newest = Math.max(newest, g.tmax);
      return { lastDay: rows.length ? Math.max(...rows.map((r) => r.day)) : null, newest };
    },
    test: browserQueries,
  };
  return be;
}
