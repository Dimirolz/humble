# humble serverless: free blog analytics on Cloudflare, with a core/adapter split

Status: **v0.1 ready** (Cloudflare adapter, verified locally; not deployed). Step 2 is open: the self-host
wazero binary, the R2 and lazy-compaction measurements, and the capacity table.
Deploy: [DEPLOY.md](DEPLOY.md). Agents: [AGENTS.md](AGENTS.md).

Core: Rust (`core/`, `core/build.sh`, details in `core/README.md`). It replaced the first Zig core with the same
`hb_*` ABI and byte-identical blob, rollup and log formats, so data written by either core reads with the other.

## Architecture

```
 blog page ── script.js (608 B gz) ── POST /api/event (text/plain beacon) ─┐
                                                                           v
 ┌──────────────────────────── Cloudflare Worker (one script) ───────────────────────────────┐
 │ http.ts (platform-neutral Request/Response handlers)                                      │
 │   ingest: allow-list, bot UA list, request.cf geo, daily salt ──> Wasm core op INGEST     │
 │           (UA parse, URL/UTM, SHA-256 visitor id) ──> 1 encoded event ──> D1 `log` row    │
 │   cron (hourly): log tail ──> Wasm COMPACT per (site, UTC day) ──> HBD1 column blob       │
 │           (bit-packed dict codes, 47 columns) + HBR2 rollup (sections: 15-min slots,      │
 │           19 dim tables) ──> D1 `blobs` (1 MB chunks) or R2 ──> manifest CAS ──> trim log │
 │   query: Wasm PLAN (which rollup sections / columns per day) ──> ranged blob reads ──>    │
 │           Wasm EXECUTE (rollup path, scan path, or merge with the uncompacted tail)       │
 │ storage: D1Storage implements Storage (log, blobs, manifest CAS, salts)                   │
 └───────────────────────────────────────────────────────────────────────────────────────────┘
        ^ default view: POST /api/query (rollups, ~45 ms locally)
        │ filtered view: GET /api/bundle (manifest + tail, 1 round trip) then parallel /api/blob ranges,
        │ cached forever (immutable keys) in the Cache API; the same hbcore.wasm runs in the browser
 dashboard SPA (static assets, DASHBOARD_TOKEN in localStorage, phone layout)
```

Same core, other hosts: Node (`scripts/core-diff.ts`, MemoryStorage), the browser (`dashboard/source.ts`
HttpSource as a read-only source), Go via wazero (`selfhost/`, in progress).

## Interfaces (src/core/interfaces.ts)

- `Storage`: `appendEvents(recs)`, `readLog(since, limit) -> {recs, pos}`, `trimLog(upTo, nowUs)`,
  `putBlob(key, bytes)`, `getBlob(key, ranges?)`, `deleteBlobs`, `getManifest() -> {version, body}`,
  `casManifest(expected, body)`, `getSalt(day, create)`, `dropSaltsBefore(day)`
- `Clock` (`nowUs`), `Config` (sites, token, tz, compaction knobs)
- Engine: `ingest(facts, ts)`, `compact()`, `compactAll(maxRuns)`, `maintenance()`;
  `runQueries(core, ReadSource, queries)` with `ReadSource` = manifest + blob ranges + tail (implemented by
  storage and by the browser's HTTP source)
- Core ABI (Wasm exports `hb_alloc/hb_call/hb_out_ptr/hb_out_len/hb_reset`): one message format
  `u32 json_len | json | u32 n | u32 len[n] | bufs`; ops ingest, compact, plan, execute, info, events.
- HTTP (http.ts): `POST /api/event`, `GET /api/health`; behind the token: `/api/config`, `/api/realtime`,
  `POST /api/query`, `/api/bundle`, `/api/manifest`, `/api/blob?k&r=off-len,...`, `/api/tail`, `POST /api/compact`.

## v0.1 product shell

- Tracker `GET /script.js`: 1017 B minified, **608 B gzipped**. Cookieless, sendBeacon with fetch-keepalive
  fallback, pushState/replaceState/popstate/`astro:page-load`, `data-site`, optional `data-dnt` (DNT/GPC),
  screen-width bucket (mobile <576, tablet <992, desktop), and it skips localhost/webdriver unless `data-allow-local`.
- Ingest: site allow-list, bot UA list, `request.cf` country/city, small UA parser in the core (browser,
  OS, versions), referrer host/path (internal navigation is not a referral), UTM params. Visitor id is
  SHA-256(salt, site, IP, UA)[:16] with a D1 salt rotated at UTC midnight; IP and full UA are never stored.
- Dashboard: public (`PUBLIC_DASHBOARD=true`, what that exposes: DEPLOY.md) or a token form, Today / 7 days / 30 days in the configured TZ, visitors, pageviews, sessions,
  bounce rate, visit duration, events, a timeseries (hours or days, empty buckets as gaps), top pages,
  entry/exit pages, referrers, countries, browsers, OS, devices, UTM sources, events, realtime visitors in
  the last 5 min (refreshes every 30 s), click-to-filter (filtered views compute in the browser).
- Config: `wrangler.jsonc` (D1, migrations, hourly cron, SITES, TZ, optional `dimailin.com/_a/*` route with
  PREFIX stripping). The local proof runs through `/_a/script.js` and `/_a/api/event`.
- Sizes (Rust core): hbcore.wasm 217,491 B raw / 91,841 B gz; Worker upload 241.7 KiB / 100.0 KiB gz (`wrangler deploy --dry-run`).
  The Zig core it replaced: 230,995 / 92,683 B, 254 / 101 KiB.

### Local proof (`scripts/local-proof.sh`, demo blog in `demo-blog/`)

wrangler dev with production vars (SITES=dimailin.com, no test mode), the blog on `blog.test:4321`,
the referrer page on `news.test:4321`. Results on a clean local D1:

| visit | expected | counted |
|---|---|---|
| desktop Chrome: newsletter link (UTMs), SPA nav, custom event, back button; then a plain link | 5 pv, 1 event | 5 pv, `subscribe` 1, ref news.test, utm newsletter |
| iPhone (CDP emulation, 390 px): `?utm_source=mastodon`, 2 SPA navs | 3 pv mobile | 3 pv, Safari/iOS, mobile, utm mastodon |
| desktop Firefox: direct | 1 pv | 1 pv, Firefox/Windows |
| unmodified headless Chrome (HeadlessChrome UA) | dropped | dropped |
| POST with Googlebot UA, `curl/8.5.0` UA | dropped | `{"ok":false,"reason":"Bot"}` |
| POST for `someone-else.com` | dropped | `{"ok":false,"reason":"UnknownSite"}` |
| totals | 9 pv, 3 visitors, 3 sessions | 9 / 3 / 3 (bounce 33%); identical before and after the cron |

Realtime gave the same numbers from the log tail (before the cron) and from today's blob (after it).
Screenshot at phone width: [docs/dashboard-phone.png](docs/dashboard-phone.png).
Note: as in Plausible, every SPA pageview carries the landing page's `document.referrer`, so the
referrer list counts pageviews from news.test (5); visitors per referrer are right (1).

## Correctness

The Go v3 generator is configured for this model: ids rotate daily, sessions are cut at midnight, and there
are no stable ids. 20,000 pageviews (22,609 events) went through real HTTP ingest of the local Worker,
with compaction after each day. 320 queries (96 dashboard + random filters, groupings, time zones, ranges),
3,885 result rows:

| path | diffs |
|---|---|
| Node, MemoryStorage: rollups / scan-only / all-tail / mixed | 0 / 0 / 0 / 0 |
| Worker (D1), rollups / scan-only | 0 / 0 |
| browser Wasm in headless Chrome, rollups / scan-only | 0 / 0 |

Bugs caught by the differential and checks along the way: JOURNAL.md. Mutation checks: step 2.

## Turbopuffer hints

Both are applied. `/api/bundle` returns the manifest and the uncompacted tail in one request; the browser
then fetches all rollup sections and column ranges in parallel (2 sequential round trips). `eventual=1`
(or `tail_cap=N`) skips or caps the tail scan for big sites; realtime stays a separate endpoint.

## Step 2 (open)

Self-host Go binary via wazero (static, chroot, overhead vs the native Rust CLI); R2 vs D1 blobs; DELETE vs DROP
trim; lazy compaction; D1 rows read/written per ingest/compaction/view; CPU; browser bytes and latency at
10k-10M pageviews/month; capacity table with current prices; Vercel/Netlify notes; verdict.
