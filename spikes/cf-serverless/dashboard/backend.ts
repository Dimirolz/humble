// Where the dashboard's numbers come from. Two builds (scripts/build-dashboard.mjs):
//   remote (default, Cloudflare): POST /api/query computes everything next to the data (the site's
//          Durable Object); the browser renders, and caches results by etag (dashboard/remote.ts).
//   browser (--compute browser): the v0.2-v0.4 path, the Wasm core in the browser over the normalized
//          chunk cache (dashboard/store.ts, dashboard/local.ts). Kept for targets without a DO.
import type { Query } from "../src/core/engine.ts";

export interface ViewReply {
  results: { id?: string; rows: any[] }[];
  rt?: { totals: any; pages: any[] };
  /** whether anything differs from the previous answer to the same view */
  changed: boolean;
  /** the status line */
  how: string;
}

export interface TestOpts {
  useRollups?: boolean;
  cache?: boolean;
  cold?: boolean;
  results?: boolean;
  batch?: boolean;
}

export interface Backend {
  readonly mode: "remote" | "browser";
  setToken(t: string): void;
  /** the view's queries, plus the realtime numbers (the 5 minutes before `now`, server clock if absent) */
  view(qs: Query[], o: { rt?: boolean; now?: number; quiet?: boolean }): Promise<ViewReply>;
  /** cached results of every query of the view, if this browser holds them all (drawn before the request) */
  peek?(qs: Query[]): Promise<{ id?: string; rows: any[] }[] | null>;
  /** test-mode anchors: the newest day with data and the newest event time (µs) */
  anchor(site: string): Promise<{ lastDay: number | null; newest: number }>;
  /** the differential's hook (window.humbleTest.browserQueries) */
  test(qs: Query[], o: TestOpts): Promise<{ results: any[]; meter: Record<string, number>; ms: number; stats: any[] }>;
}
