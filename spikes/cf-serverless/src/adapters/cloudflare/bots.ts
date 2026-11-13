// Bot filtering v2, the Cloudflare part. The portable rules live in the core (UA needles,
// no "Mozilla/" prefix, and the tracker-only signal: a hit without the screen class `s` was not sent by the
// script in a browser); every adapter gets them. This file adds what only Cloudflare knows for free: the
// network (request.cf.asn). Self-host would read the ASN from an IP->ASN table (iptoasn.com, ~9 MB gz);
// Vercel and Netlify give no ASN, so there only the core rules apply. See napkin/BOTS.md.
//
// Drops happen in the Worker, before any DO request, so a bot costs 1 Worker request and nothing else. The
// counts per reason are batched in the isolate and ride on the site's next accepted event (0 extra requests);
// a batch that waits too long or grows big is sent alone (1 DO request per batch).
import type { Drop } from "../do/sitelog.ts";
import { DROP_SLOT_US } from "../do/storage.ts";

export type AsnMode = "off" | "cloud" | "strict";

/** hyperscaler clouds: where headless browsers run at scale, and where (measured) almost no VPN exits */
export const CLOUD_ASNS = new Set([
  16509, 14618, 8987, // Amazon AWS
  396982, // Google Cloud (not 15169: Google's own network)
  8075, // Microsoft Azure (also Microsoft's corporate egress, Windows 365: a known small false positive)
  31898, // Oracle Cloud
  45102, 37963, // Alibaba Cloud
  132203, 45090, // Tencent Cloud
  136907, 55990, // Huawei Cloud
]);
/** VPS and dedicated hosting: bots too, but also 40-60% of commercial VPN exits and nearly every
 *  self-hosted VPN (Outline, Amnezia, WireGuard on a VPS). Only with BOT_ASN=strict. */
export const HOSTING_ASNS = new Set([
  14061, // DigitalOcean
  63949, // Akamai/Linode
  20473, // Vultr
  24940, 213230, // Hetzner
  16276, // OVH
  12876, // Scaleway
  51167, // Contabo
  60781, 28753, 16265, 30633, // Leaseweb
  8560, // IONOS
  47583, // Hostinger
  9009, // M247
  60068, 212238, // Datacamp / CDN77
  40676, // Psychz
  8100, // QuadraNet
  36352, // ColoCrossing
  54290, // Hostwinds
  36007, // Kamatera
  199524, // G-Core Labs
  49505, // Selectel
  9123, // Timeweb
  210644, // Aeza
  29802, // Hivelocity
  7979, // Servers.com
  21859, // Zenlayer
  62240, // Clouvider
  35916, // MultaCom
  46562, // Performive
]);
/** relays real people use (iCloud Private Relay, WARP, Google): never a bot by network alone. They must stay out of
 *  CLOUD_ASNS and HOSTING_ASNS (scripts/side-test.ts checks it), so asnBot needs no runtime check. */
export const NEVER_ASNS = new Set([13335, 36183, 20940, 16625, 54113, 714, 6185, 15169]);

export function asnMode(v: string | undefined): AsnMode {
  return v === "off" || v === "strict" ? v : "cloud";
}

export function asnBot(mode: AsnMode, asn: number): boolean {
  if (mode === "off" || !asn) return false;
  return CLOUD_ASNS.has(asn) || (mode === "strict" && HOSTING_ASNS.has(asn));
}

/** the core's rejection -> the drop reason (null: not a bot, e.g. a bad payload or an unknown site) */
export const DROP_REASON: Record<string, string> = { Bot: "ua", NoJs: "nojs" };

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
