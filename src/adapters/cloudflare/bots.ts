// Bots are dropped in the Worker, before any DO request, so one costs 1 Worker request and nothing else. Who is a bot is
// decided in core/rules/src/traffic.rs. Here the counts per reason are batched in the isolate and ride on the site's next
// accepted event (0 extra requests); a batch that waits too long or grows big is sent alone (1 DO request per batch).
import type { Drop } from "../do/sitelog.ts";
import { DROP_SLOT_US } from "../do/storage.ts";

/** a batch is sent alone after this many drops or this long since its first drop */
export const DROP_FLUSH_N = 200;
export const DROP_FLUSH_MS = 600_000;

/** Drop counters of one Worker isolate, per site. */
export class DropBatch {
  #m = new Map<string, { first: number; n: number; c: Map<string, number> }>();
  add(site: string, tsUs: number, reason: string, nowMs: number) {
    let b = this.#m.get(site);
    if (!b) this.#m.set(site, (b = { first: nowMs, n: 0, c: new Map() }));
    const k = Math.floor(tsUs / DROP_SLOT_US) + "|" + reason;
    b.c.set(k, (b.c.get(k) ?? 0) + 1);
    b.n++;
  }
  take(site: string): Drop[] | undefined {
    const b = this.#m.get(site);
    if (!b) return undefined;
    this.#m.delete(site);
    return [...b.c].map(([k, n]) => {
      const i = k.indexOf("|");
      return [+k.slice(0, i), k.slice(i + 1), n];
    });
  }
  /** sites whose batch should go alone now */
  due(nowMs: number): string[] {
    const out: string[] = [];
    for (const [s, b] of this.#m) if (b.n >= DROP_FLUSH_N || nowMs - b.first >= DROP_FLUSH_MS) out.push(s);
    return out;
  }
  size(): number {
    return this.#m.size;
  }
}

/** the isolate's batch (module state lives as long as the isolate) */
export const drops = new DropBatch();
