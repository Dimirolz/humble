import type { Adapter, Dim, ListPage, Overview, Query, Realtime, Config } from "./contract.ts";

/** The adapter in use: the fixture one when public/fake/api.js loaded it, else HTTP against the DO API. */
export function adapter(): Adapter {
  const fx = (window as unknown as { humbleFixture?: Adapter }).humbleFixture;
  return fx ?? http(new URL("./api/v1/", location.href).href);
}

/** HTTP adapter for the proposed endpoints (see CONTRACT.md). Not wired yet: the DO API is being built. */
export function http(base: string): Adapter {
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`The analytics API answered HTTP ${r.status}.`);
    return r.json();
  };
  return {
    config: async () => (await fetch(base + "config")).json() as Promise<Config>,
    overview: (q: Query) => post<Overview>("overview", q),
    list: (q: Query, dim: Dim, opts) => post<ListPage>("list", { ...q, dim, ...opts }),
    realtime: async () => (await fetch(base + "realtime")).json() as Promise<Realtime>,
  };
}
