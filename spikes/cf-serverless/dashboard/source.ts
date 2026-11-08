// The browser as a host of the core: a read-only source over the Worker's HTTP API. Immutable blobs
// (day columns and rollups) are cached in the Cache API, so revisiting a range downloads only new days.
import type { ReadSource } from "../src/core/engine.ts";
import type { LogRecord, Manifest } from "../src/core/interfaces.ts";

export interface Meter {
  bytes: number; // bytes over the network (cache misses)
  cached: number; // bytes served from the Cache API
  requests: number;
}

export class HttpSource implements ReadSource {
  meter: Meter = { bytes: 0, cached: 0, requests: 0 };
  private m: Manifest | null = null;
  private tailRecs: LogRecord[] = [];
  sites: string[] = [];
  tailCapped = false;
  base: string;
  token: string;
  useCache: boolean;
  constructor(base: string, token: string, useCache = true) {
    this.base = base;
    this.token = token;
    this.useCache = useCache && typeof caches !== "undefined";
  }

  /** API paths are relative to the dashboard, so it also works under a route prefix (/_a/) */
  private url(path: string): string {
    return (this.base.endsWith("/") ? this.base : this.base + "/") + path.replace(/^\//, "");
  }

  private async get(path: string): Promise<Response> {
    const r = await fetch(this.url(path), { headers: this.token ? { authorization: "Bearer " + this.token } : {} });
    this.meter.requests++;
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return r;
  }

  /** manifest + tail in one request (turbopuffer-style: few sequential round trips) */
  async load(site: string, eventual = false): Promise<void> {
    const r = await this.get(`/api/bundle?site=${encodeURIComponent(site)}${eventual ? "&eventual=1" : ""}`);
    const t = await r.text();
    this.meter.bytes += t.length;
    const j = JSON.parse(t);
    this.m = j.manifest;
    this.sites = j.sites;
    this.tailCapped = j.tailCapped;
    this.tailRecs = (j.tail as string[]).map((s) => {
      const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      return { site, day: new DataView(b.buffer).getInt32(0, true), data: b.subarray(4) };
    });
  }

  async manifest(): Promise<Manifest> {
    if (!this.m) throw new Error("load() first");
    return this.m;
  }
  async tail(): Promise<LogRecord[]> {
    return this.tailRecs;
  }

  private async cachedBytes(path: string): Promise<Uint8Array> {
    const url = new URL(this.url(path), location.href).href;
    let cache: Cache | null = null;
    if (this.useCache) {
      cache = await caches.open("humble-blobs-v1");
      const hit = await cache.match(url);
      if (hit) {
        const b = new Uint8Array(await hit.arrayBuffer());
        this.meter.cached += b.length;
        return b;
      }
    }
    const r = await this.get(path);
    const b = new Uint8Array(await r.arrayBuffer());
    this.meter.bytes += b.length;
    if (cache) await cache.put(url, new Response(b, { headers: { "content-type": "application/octet-stream" } }));
    return b;
  }

  async blob(key: string): Promise<Uint8Array> {
    return this.cachedBytes(`/api/blob?k=${encodeURIComponent(key)}`);
  }
  async blobRanges(key: string, ranges: [number, number][]): Promise<Uint8Array[]> {
    const b = await this.cachedBytes(`/api/blob?k=${encodeURIComponent(key)}&r=${ranges.map(([o, l]) => `${o}-${l}`).join(",")}`);
    const out: Uint8Array[] = [];
    let p = 0;
    for (const [, l] of ranges) {
      out.push(b.subarray(p, p + l));
      p += l;
    }
    return out;
  }
}
