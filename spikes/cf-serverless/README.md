# humble serverless: free blog analytics on Cloudflare, with a core/adapter split

Status: **v0.2 storage on this branch (spikes/cf-serverless-v02), verified locally, not deployed.** v0.1 is
live on dimailin.com/_a/ from spikes/cf-serverless. Deploy: [DEPLOY.md](DEPLOY.md). Agents: [AGENTS.md](AGENTS.md).

Core: Rust (`core/`, `core/build.sh`, details in `core/README.md`), one Wasm module for the Worker, the browser
and Node.

## Architecture (v0.2)

```
 blog page ── script.js (608 B gz) ── POST /api/event ──> Worker: ingest (Wasm) ──> D1 `log` row (1 write)
 ┌──────────────────────────── Cloudflare Worker (one script) ───────────────────────────────────┐
 │ cron, every minute: ONE compaction step (engine.tick), each within ~10 ms CPU:                 │
 │   l0     cut a part from the log tail when N=2000 events wait or the oldest is T=15 min old     │
 │   merge  4+ small parts of an open day -> one part (at most M=8000 events out)                  │
 │   split / seal   a closed day -> visitor-range shards of <= M events, sealed with rollups       │
 │   rollup a closed day with >1 sealed shard -> one rollup-only segment R (sum of the shards')    │
 │   trash  replaced objects are deleted after a 15 min grace; GC + re-plan once a day             │
 │ segments: HBD2, 68 chunks (META, 20 rollup sections, 47 columns), each LZ4-compressed alone      │
 │   -> R2 `humble-blobs` under immutable content-hash keys <site>/<day>/<sha>                      │
 │ manifest in D1: m_state (version CAS, log position, work list, trash) + m_days (one row per      │
 │   (site, day): segments with per-chunk offsets, ver); one D1 batch commits state + day rows      │
 │ reads: /api/bundle (state + changed day rows + log-tail diff, one D1 batch)                      │
 │        /api/o/<key> + Range -> Cache API (edge) or R2 range stream, cache-control immutable      │
 └────────────────────────────────────────────────────────────────────────────────────────────────┘
 dashboard: Store (dashboard/store.ts), a normalized client cache
   IndexedDB chunks "segKey|phys" -> memory LRU of decoded chunks -> result cache keyed by
   (query, segment keys, tail count); sync on open (diff by version) behind a "syncing" screen when
   it downloads > 1 MB; persist(); an evicted IndexedDB (Safari) is a full re-sync.
   Every view, the default one included, runs plan + execute in the browser's Wasm.
   "compute on the Worker" (and agents) use POST /api/query, the same engine over D1 + R2.
```

Same core, other hosts: Node (`scripts/core-diff.ts`, MemoryStorage), the browser (`dashboard/store.ts`),
Go via wazero (`selfhost/`, in progress). A public-bucket design (browser reads R2 directly) is written
up but not used: [docs/direct-r2.md](docs/direct-r2.md).

### Why an LSM with N-or-T parts
v0.1 rebuilt today's whole day blob from the blob plus the tail on every view (64 ms core at 1M) and in
the hourly cron (49 ms p50). That scales with the day, so it breaks Free's 10 ms early. v0.2 never
rewrites a day on the hot path. The log becomes small immutable parts (N events or T minutes), parts are
merged in bounded steps (M events), and a closed day is resharded by visitor hash into sealed shards
that are disjoint by visitor. Visitors and sessions are then additive across shards, so:
- **Exact daily visitors:** a visitor lives in one shard, so the sum over shards counts each one once.
  An open day (overlapping parts) is answered by the scan path, which deduplicates.
- **The day rollup R** is the per-table sum of the shard rollups. It is byte-identical to the rollup of
  the whole day built at once (unit test `merge_of_parts_equals_build` in merge.rs). It is valid only while every
  shard is sealed and R.n equals the sum of the shards' n; late events re-seal a shard, R goes stale, the
  reader ignores it, and the next step rebuilds it.
- **Crash safety:** a step writes its new objects, then commits state + day rows in one D1 batch guarded
  by the state version (CAS). The day row upsert only applies if the state row now carries this step's
  commit id. Objects it replaced go to a trash list and are deleted 15 minutes later (readers holding the
  old manifest finish first). A crash leaves orphans at worst, which the daily GC lists and removes.

### v0.1 data
A v0.1 day (HBD1 blob + HBR2 rollup in D1 `blobs`) is listed as a `legacy` day and stays readable. The
scheduler migrates one legacy day per step into HBD2 shards in R2 (169 steps for a 30-day 1M site, each
<= 4 ms core). The differential on the migrated database: 0 diffs.

## Interfaces (src/core/interfaces.ts)

- `Storage`: log (`appendEvents`, `readLog`, `trimLog`, `logPending`), objects (`putObject`,
  `getObject(key, ranges)`, `deleteObjects`, `listObjects`), manifest (`getState`, `getDays(site, from,
  to, sinceVer?)`, `snapshot(site, from, to, sinceVer?, afterId?)`, `commit(expectedVersion, state,
  dayRows)`), salts.
- Engine: `ingest`, `tick(nowUs)` (one step: trash, l0, or the first day on the work list),
  `compactAll`, `maintenance(force)` (daily GC and re-plan); `runQueries(core, ReadSource, queries,
  {useRollups, window})` with `ReadSource` = day rows + chunk reads + tail (implemented by the storage
  and by the browser `Store`). `planDay(row, closed, cfg)` is the whole policy, pure.
- Core ABI: `hb_alloc/hb_call/hb_out_ptr/hb_out_len/hb_reset`, message `u32 json_len | json | u32 n |
  u32 len[n] | bufs`; ops ingest, compact, plan, execute, info, events, l0 part, merge/split/seal,
  inflate, day rollup (10).
- HTTP: `POST /api/event`, `GET /api/health`; behind the token (or public): `/api/config`,
  `/api/realtime`, `POST /api/query`, `/api/bundle?site&from&since&after&tail_cap`, `/api/o/<key>`
  (Range), `/api/manifest`; owner only: `POST /api/compact?now&steps&force&maintenance=1`; test mode:
  `/api/test/bulk`.
- Worker vars: `PART_EVENTS` (N, 2000), `PART_AGE_MIN` (T, 15), `MERGE_EVENTS` (M, 8000), `CODEC`
  (1 = LZ4), `EDGE_CACHE`.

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
are no stable ids. Data: 20,000 pageviews (22,609 events). Query sets: random 320 (3,885 result rows),
boundary 400 (9,248), coverage 256 (4,264). Mixed day states: open days of overlapping parts,
multi-shard sealed days with and without the day rollup, a 2,500-event log tail. Tiny N/M
(`--part 20 --merge 50`) push every day through parts, merges, splits and seals.

| path | diffs |
|---|---|
| Node, MemoryStorage: q320 rollups on / off, qb400 + tail, qc + tail | 0 / 0 / 0 / 0 |
| Node: crash fuzzing (a step throws after an object put, before or after the manifest commit, P = 5-20%) with two engines ticking one storage concurrently (CAS conflicts) | 0 |
| Worker (wrangler dev, D1 + local R2, real HTTP ingest, 1,609 l0 / 458 merge / 455 split / 461 seal / 99 rollup steps): q320 on / off, qb400, qc on / off | 0 each |
| Chrome (dashboard Store over that Worker): cold, IndexedDB, memory and result-cache passes; q320 on / off, qb400, qc | 0 in all 16 |
| v0.1 -> v0.2 migration of a real v0.1 database, then q320 | 0 |

Invariants checked after every Node run: every live object exists; GC leaves exactly live + trash and
never deletes trash inside its grace; 32 minutes later nothing unreferenced is left; every closed day is
sealed and every multi-shard closed day has a current day rollup.

Mutation check (`core/tests/mutants.py`, 34 mutants in the core, the engine and the storage): see below.

Bugs the checks found while building v0.2: JOURNAL.md.
