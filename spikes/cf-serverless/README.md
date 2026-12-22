# humble serverless: free blog analytics on Cloudflare, with a core/adapter split

Status: **v0.3 LIVE on dimailin.com/_a/ since 2026-11-09: the DO log, variant B** (`wrangler.jsonc`;
dashboard and tracker are static assets under `public/_a/`, so they do not invoke the Worker). The v0.2 D1 mode is
`wrangler.d1.jsonc`, variant A (R2) `wrangler.do.jsonc`.
The log, manifest and salts move from D1 to one SQLite Durable Object per site; compaction runs from its
alarm. **Free up to ~2.4M pageviews/month, limited by requests** (v0.2 on D1: ~1.2M, limited by D1 rows written).
Cost proof, table and durability: [napkin/DO-LOG.md](napkin/DO-LOG.md). Real-account test (designed, not run):
[docs/do-real-account-test.md](docs/do-real-account-test.md). v0.1 is live on dimailin.com/_a/ from
spikes/cf-serverless. Deploy: [DEPLOY.md](DEPLOY.md). Agents: [AGENTS.md](AGENTS.md).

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
  screen-width bucket (mobile <576, tablet <992, desktop), and it skips localhost unless `data-allow-local` (v0.1-v0.5
  also skipped webdriver; v0.6 sends it with a flag, see below).
- Ingest: site allow-list, bot UA list, `request.cf` country/city, small UA parser in the core (browser,
  OS, versions), referrer host/path (internal navigation is not a referral), UTM params. Visitor id is
  SHA-256(salt, site, IP, UA)[:16] with a D1 salt rotated at UTC midnight; IP and full UA are never stored.
- Dashboard: public (`PUBLIC_DASHBOARD=true`, what that exposes: DEPLOY.md) or a token form, Today / 7 days / 30 days in the configured TZ, visitors, pageviews, sessions,
  bounce rate, visit duration, events, a timeseries (hours or days, empty buckets as gaps), top pages,
  entry/exit pages, referrers, countries, browsers, OS, devices, UTM sources, events, realtime visitors in
  the last 5 min (refreshes every 30 s), click-to-filter (filtered views compute in the browser).
- Config: `wrangler.d1.jsonc` for the D1 mode (D1, migrations, cron, SITES, TZ, optional `dimailin.com/_a/*` route with
  PREFIX stripping); production is `wrangler.jsonc` (DO log, assets under `/_a/`). The local proof runs through `/_a/script.js` and `/_a/api/event`.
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

v0.2 run (2026-11-08, clean local D1 + R2): the same 9 / 3 / 3 / 1 event from the log tail (realtime), after
the first cron tick cut today's part into R2 (one HBD2 segment, 68 chunks, open day), from `/api/query`, and in
Chrome from the dashboard's own Store (cold: 1,050 B in 1 Range request; warm: 120 B, chunks from IndexedDB).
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

Mutation check (`core/tests/mutants.py`, 34 mutants in the core, the engine and the storage): **30 caught**.
With the filter-set block mutants it is 44 mutants, **39 caught**; `fx-open-tail-other-days`
(the core's own day filter on an open day's tail) is equivalent too, since both hosts pass only that day's records.
With the DO-compute mutants (block cache, etags, yields) it is 52 mutants, **47 caught**; the
5 survivors are the equivalent ones listed here.
The 4 v0.3 survivors are equivalent under the host contract:
- `slot-bucket-split-unchecked`: the offset check already covers it on 15-minute zones;
- `merge-ignores-day`: the engine only sends one day's events to a merge;
- `in-range-to-exclusive`: the day pre-filter admits one more day, and the per-event time filter drops it;
- `per-user-never`: it disables per-visitor storage of constant dimensions, so only the bytes change.

`l0-trim-too-far` first escaped because MemoryStorage never reused log ids. It now assigns ids like
SQLite (max + 1), so a log trimmed to empty restarts at 1 and the lost events show up.

Bugs the checks found while building v0.2: JOURNAL.md.

## v0.1 vs v0.2 at 1M pageviews/month

Local wrangler dev + headless Chrome, median of 3. Details, 100k numbers and method: [napkin/V02.md](napkin/V02.md).
v0.1 numbers are from [napkin/README.md](napkin/README.md).

| | v0.1 | v0.2 |
|---|---|---|
| storage | D1 `blobs`, 1 MB chunks, uncompressed | R2, immutable content-hash keys, per-chunk LZ4 |
| stored per month of data | 32 MB | 28 MB (incl. 4-5 shards/day + day rollups) |
| compaction | hourly cron rebuilds each touched day: 49 ms p50, 106 ms max core | per-minute cron, one bounded step: p95 ≤ 8 ms CPU (rollup 10), core max 15-25 ms |
| today on every view | rebuilt from the full day blob + tail (~64 ms) | never rebuilt: today's parts + small tail |
| default 30-day view | Worker `/api/query`: 103 ms core, 1,431 D1 rows read | browser: Worker serves bundle (33 rows, no Wasm) + Range streams |
| (a) 30 days in the browser, cold bytes / requests | 6.85 MB / 36 | 2.84 MB / 45 |
| (a) cold: none / Fast 4G / Slow 4G | 1.27 / 8.6 / 42.7 s | 0.78 / 4.8 / 21.4 s |
| (a) warm: bytes, none / Fast 4G / Slow 4G | 52 KB bundle, 0.26 / 1.26 / 3.91 s | 128 B, 0.20 / 1.14 / 3.56 s |
| (b) country=DE cold bytes, none / Fast 4G / Slow 4G | 15.3 MB, 3.5 / 17.7 / 91.7 s | 12.8 MB, 3.0 / 19.9 / 93.2 s |
| (b) warm, none | 0.50 s | 0.56 s (0 B but the bundle diff) |
| (c) today, browser, cold bytes, none / Slow 4G | 1.60 MB, 0.71 / 13.3 s | 1.06 MB, 0.63 / 11.6 s |
| browser Wasm, 12 queries warm: (a) / (b) / (c) | 113 / 301 / 96 ms | 52 / 279 / 32 ms |
| Worker-path view (agents), core / D1 rows | 103 ms / 1,431 | 44 ms / 33 (+38 R2 reads) |
| realtime poll | Worker call, tail scan | bundle diff 128 B + recompute from memory, ~20 ms |
| D1 rows written per day | ~76k | 82.6k (41.1k ingest + 41.5k trim and manifest) |
| hbcore.wasm raw / gzip | 217,491 / 91,841 B | 298,356 / 119,790 B |

## DO log mode (`wrangler.jsonc` = variant B, production; `wrangler.do.jsonc` = variant A)
- **Ingest:** the Worker drops bots and unknown sites with its own core call, then makes one RPC to the
  site's object (`SITELOG.idFromName(site)`), with no retry. The object group-commits with W =
  `FLUSH_MS` (1 s): the first event after a quiet second is written at once, later ones join a batch
  committed at lastCommit + W. Each commit is one WAL row written, and the ack is sent only after it.
  Rows written from ingest are therefore ≤ 86,400/day by construction.
- **Compaction:** the v0.2 engine, one step per alarm. The alarm is set only when its due time changes.
  Manifest tables `m_state`/`m_days`, salts, and the WAL live in the object's SQLite.
- **Objects:** `OBJECTS=r2` (variant A, R2, needs billing enabled) or `OBJECTS=do` (variant B, 1 MB
  chunk rows in the object's SQLite, no card; 1 GB per object on Free ≈ 3 years at 1M pv/month).
- **Reads:** through the Worker; one RPC session per HTTP read (1 DO request), plus one per `/api/o`
  Range on B. Browser Store, bundle and Range protocol are unchanged.
- **Migration from v0.2:** `POST /api/migrate?site=` in bounded steps (salts, manifest, B objects, D1 log
  tail). D1 is only read.
- **Upgrade of pre-v0.5 data:** `POST /api/admin/rewrite?site=[&dry=1]` (owner key; one-off, idempotent): stored
  paths through the v0.5 URL hygiene, so `/post/` and `/post` become one row (docs/CUTOVER-v05.md).
- **Checks:**
  - differential 0 diffs: Node (both variants, crash fuzz), Worker, Chrome, after migration;
  - local e2e 9 / 3 / 3 / 1;
  - DO mutants: `scripts/do-mutants.py`.
- Busiest day vs the Free limits (A ≈ B):

| pv/month | Worker req | DO req | DO rows written | DO GB-s | first limit |
|---|---|---|---|---|---|
| 100k | 4% | 4% | 5% | 0.3% | none |
| 1M | 41% | 42% | 36% | 10% | none |
| 1M + spike day (+28.7k) | 70% | 70% | 40% | 14% | none |
| 3M | 124% | 124% | 66% | 31% | requests |

## Filtered views: filter-set blocks in the DO (not deployed)
A filtered view no longer downloads scan columns. Per day, the site's DO computes one **filter-set
block** for the view's filter set and split slot k:
- the block holds totals and the 10 dashboard lists, with every metric for the whole UTC day and for
  the pieces [0, k) and [k, 96) of 15-minute slots;
- it covers sealed days, and open days too (merge of parts + WAL tail at the reader's log position);
- the browser gets all blocks in one `POST /api/fx`; rollup chunks and other reads go in one
  `POST /api/read` batch instead of a GET per range.

No format change, no migration. Details, method and raw data: [napkin/FILTERED.md](napkin/FILTERED.md).

| cold 30-day view, Asia/Tbilisi | v0.3 | new |
|---|---|---|
| 1M, country = DE: bytes / Worker requests | 12.8 MB / 386 | 0.99 MB / 4 |
| 1M, country = DE: unthrottled / Fast 4G / Slow 4G | 8.8 / 21.3 / 94 s | 1.4 / 2.9 / 10.7 s |
| 1M, unfiltered: bytes / Worker requests | 2.88 MB / 41 | 2.39 MB / 5 |
| 10M (7 days measured ×30/7), country = DE | ~124 MB / ~2,700 req | ~1.35 MB / ~7 req (fx split by 3M events) |
| browser Wasm memory, 1M DE | 76 MB | 5.7 MB |
| DO core per cold filtered view | 0 | ~0.2 s (1M), ~2 s (10M) |

Reads no longer move the Free ceiling, which is ~2.4M pv/month from ingest alone. Pair rollups,
block skipping and per-block encodings were measured and did not pay (FILTERED.md).

Checks: 0 diffs vs Go v3 in Node, `do-matrix` (both variants), Worker and Chrome, including the new
filter-heavy qf400 set; 39/44 mutants caught; local e2e 9 / 3 / 3 / 1, with a filtered view through
`/api/fx` matching the v0.3 path.

The run with the thin dashboard (2026-11-10, production `wrangler.jsonc`, thin dashboard): 9 / 3 / 3 / 1 again; the
default view is 1 POST /api/query computed in the DO (cold 4.0 KB, 12 queries computed; warm 1.2 KB, all 12
`same` from IndexedDB); the filtered view `path = /` gives 4 / 3 / 3 both in the DO and in the browser-compute
build (blocks via /api/fx).

## All queries in the DO (not deployed)
The site's Durable Object computes every view and agent query (`POST /api/query`, `src/core/serve.ts`):
filter-set blocks first (unfiltered too), a block cache for sealed days in the DO's SQLite (evicted when a
day's segments change, ≤ 2,000 puts a day), and per-query etags so a reload gets `{same: true}`. The
Cloudflare dashboard is thin: **12.3 KB / 5.2 KB gz, no Wasm** (was 25.9 KB + 345.6 KB Wasm, ~146 KB gz);
it keeps results in IndexedDB. The browser-compute dashboard stays buildable (`--compute browser`).
Details: [napkin/DOCOMPUTE.md](napkin/DOCOMPUTE.md).

| 1M pv/month, cold 30-day view | v0.3 | filter blocks | DO compute |
|---|---|---|---|
| default: bytes / requests | 2.88 MB / 41 | 2.39 MB / 5 | 4.9 KB / 1 |
| default: unthrottled / Slow 4G | 1.54 / 22.3 s | 1.06 / 18.0 s | 1.00 / 3.30 s |
| country = DE: bytes / requests | 12.8 MB / 386 | 0.99 MB / 4 | 4.3 KB / 1 |
| country = DE: unthrottled / Slow 4G | 8.8 / 94 s | 1.4 / 10.7 s | 0.62 / 3.13 s |
| warm reload, Slow 4G | ~4 s | ~4.5 s | 2.35 s (cached drawn at 1.7 s) |
| DO wall per view: first cold / second browser / warm | 0 | ~0.2 s (filtered) | 0.66 s / 0.10 s / 7 ms |

At 10M (7 days) the first cold view costs the DO ~2 s, a second browser ~0.3 s. Free ceiling with views:
N ≈ (100,000 − Q) / 41.2k × 1M pv/month for Q dashboard + agent requests a day (Q = 1,000: 2.40M);
DO GB-s and rows written (cache ≤ ~4.1k rows a day) stay far below their limits.

Checks: 0 diffs vs Go v3 in Node (`do-matrix`, 36/36, with query/compaction races around the cache), Worker
and Chrome (43/43, thin and browser-compute builds); 47/52 mutants caught (all 8 new); local e2e 9 / 3 / 3 / 1.

## v0.4 candidate: the Solid dashboard on the API v1 (not deployed)
Branch `spikes/cf-v04`. The Cloudflare build (`npm run build:prod`) is now the SolidJS dashboard
(`dashboard-solid/`), with its JS and CSS inlined into `public/_a/index.html`. Its design is
calm-color with the blue palette (from spikes/design-calm; `dashboard-solid/README.md`). The data path is unchanged. The
old thin dashboard is `--ui thin` (and `thin.html` with `--with-browser`); browser compute is
`--compute browser`.

API v1 (`src/core/v1.ts`, contract `dashboard-solid/CONTRACT.md`):
- `GET /api/v1/config`, `POST /api/v1/overview`, `POST /api/v1/list`, `GET /api/v1/realtime`;
- each call is 1 Worker + 1 DO request; config is answered in the Worker. The Worker validates (400 before any
  DO request), and the DO plans the call into `/api/query` queries through `serveQueries` (day blocks, the
  block cache, etags), so v1 and `/api/query` cannot disagree;
- the overview = tiles, both series, 10 top lists (+ distinct-key counts), with config and realtime riding
  along, one combined etag (`have` -> `{same: true}`);
- `index.html` starts the overview request before the JS runs. The browser keeps the last 24 overviews in
  localStorage, draws the kept copy at once and revalidates it by etag;
- realtime polls every 30 s while the tab is visible, every 5 min after 10 min without input.

| 1M, 30-day view, Tbilisi (same machine and state) | thin dashboard | v0.4 Solid (inlined) | v0.4 split JS/CSS |
|---|---|---|---|
| cold: requests / bytes | 6 / 16.1 KB (+ config) | **2 / 29.0 KB** (page 25.8 + overview 3.2) | 5 / 30.0 KB |
| cold drawn: none / Fast 4G / Slow 4G | 0.38 / 1.17 / 3.32 s | **0.15 / 0.39 / 1.22 s** | 0.18 / 0.46 / 1.40 s |
| warm: requests / bytes | 4 / 2.3 KB | **2 / 0.8 KB** | 4 / 1.3 KB |
| warm drawn: none / Fast 4G / Slow 4G | 0.09 / 0.72 / 2.36 s | 0.12 / 0.38 / 1.18 s | 0.12 / 0.44 / 1.26 s |
| warm: kept copy on screen, Slow 4G | 1.75 s | **0.67 s** | 1.20 s |
| DO wall per view: first cold / 2nd browser / warm | 658 / 100 / 7 ms | 713 / 60 / 3 ms | same |
| DE / path / today, cold Slow 4G | 3.13 / 3.27 / 3.16 s (before) | 1.38 / 1.39 / 1.40 s (split build) | |

calm-color blue, same 1M state rebuilt from the same generator (identical numbers on screen),
inline build, medians of 3 (first cold: 1 run after clearing the block cache):

| 1M, 30-day view, Tbilisi | v0.4, Kumo look | v0.4, calm-color blue |
|---|---|---|
| page (index.html, inlined JS + CSS), gz | 25.8 KB | **23.3 KB** |
| cold: requests / bytes | 2 / 29.0 KB | 2 / 26.5 KB |
| cold drawn: none / Fast 4G / Slow 4G | 0.15 / 0.39 / 1.22 s | 0.16 / 0.39 / 1.20 s |
| warm: requests / bytes | 2 / 0.8 KB | 2 / 0.8 KB |
| warm drawn: none / Fast 4G / Slow 4G | 0.12 / 0.38 / 1.18 s | 0.13 / 0.37 / 1.18 s |
| warm: kept copy on screen, Slow 4G | 0.67 s | 0.66 s |
| first cold after a cache clear: none / Slow 4G (DO wall) | 713 ms DO | 0.77 / 1.36 s (658-696 ms DO) |
| DE / path / today, cold Slow 4G | 1.38 / 1.39 / 1.40 s (split build) | 1.20 / 1.19 / 1.20 s (inline) |

Free budget: dashboard use costs Q Worker requests a day (and as many DO requests). The ceiling is
N ≈ (100,000 − Q) / 41.2k × 1M pv/month (Worker requests bind; the DO's ingest share is 38.1k per 1M).
- a dashboard visit = 1 request (the overview) + 1 per period/filter change + 1 per "Show all" search;
- a tab left visible and idle all day: ~306 polls (20 in the first 10 min, then 12/h); the thin dashboard: 2,880;
- a tab actively watched for an hour: 120 polls.

| Q a day | 0 | 1,000 (owner, a few visits) | 3,000 (10 idle tabs open all day) | 10,000 | 30,000 |
|---|---|---|---|---|---|
| ceiling | 2.43M | 2.40M | 2.35M | 2.18M | 1.70M |

Gate: v1 vs Go v3 through an independent reference (`scripts/v1-ref.mjs`):
- Node (`do-diff --v1`, in do-matrix), the Worker (`scripts/v1-http.mjs`, also vs `/api/query`, etags, 400s)
  and Chrome through the dashboard's adapter (`scripts/v1-browser.mjs`): 0 diffs;
- `core/tests/mutants.py`: 56 of 61 caught, including all 9 new v1 mutants; the 5 survivors are the known equivalent ones;
- the smoke checks (`dashboard-solid/bench/smoke.mjs`, 25 checks) on the 1M site and on a copy of production's shape
  (`scripts/prod-shape.mjs`); `scripts/local-proof.sh`.

Cutover runbook: `docs/CUTOVER-v04.md`. Phone shots: `docs/v04/`.

## v0.5 track: periods, sites, more lists, channels, export (not deployed)
Branch `spikes/v05-dash` (from `spikes/cf-v04`). The core (Wasm) and ingest are unchanged; everything below is in
`src/core/v1.ts`, two new platform-neutral modules (`src/core/channels.ts`, `src/core/export.ts`), the DO's `v1()`
and the Worker routes, and the Solid dashboard. Contract and examples: `dashboard-solid/CONTRACT.md`.

- **Periods**: today, yesterday, 7 / 30 / 90 days, 12 months (from the 1st, 11 months back), all time (from the
  first day with data) and a custom range (`{from, to}` local dates, ≤ 3,660 days). Buckets: hour (1 day), day
  (≤ 62 days), week (≤ 200 days, Mondays), month; `granularity` overrides (a too-fine custom one is a 400). Week and
  month buckets are sums of the daily rows (visitors are daily-salted, so a month's visitors are summed daily
  visitors, as the day view already does). Every answer echoes `range` (resolved dates, days, granularity, tz).
- **Sites**: `GET /api/v1/sites` from `SITES` in the Worker (no DO request); `config.sites` feeds a switcher that
  is shown only with more than one site. `?site=host` selects; the first site is the default.
- **More lists**, fetched with one `list` call when their tab is opened: UTM medium / campaign / term / content
  (sub-words under UTM), cities under a country filter (the Countries list drills down), browser and OS versions
  under a browser / OS filter, hostnames (a Pages tab shown only with more than one host).
- **Channels** (`src/core/channels.ts`, one table): Direct, Search, Social, Email, AI assistants, Referral, Paid,
  from utm_medium first, then the referrer host. It is the first Sources tab; a channel row opens its referrers /
  mediums. Known over-count: a reader who arrived through two channels on one day counts in both, and Direct
  (= visitors − the rest) shrinks by as much (stated on the page and in the contract).
- **Export**: CSV / JSON of any list ("Show all" sheet) and of the whole view (footer: totals, previous, both series,
  every list on screen). Agents: `GET /api/v1/export?day=` = NDJSON of one local day's raw events, owner token only
  (401 without it, also on a public dashboard).
- **First screen**: still one request (the overview: tiles, chart, Pages, Sources/Channels, Countries, Devices,
  Events). Periods: Today / 7 days / 30 days on the bar, the rest under "More".

New per-view requests: none on the first screen. Opening a lazy tab = 1 `list` request; while it stays open, a
period/filter change fetches its list beside the overview (2 requests instead of 1). Ingest is unchanged.

Numbers (same machine, same 1M state for v0.4 and v0.5, inline build; medians; DO numbers from test-mode counters):

| 1M, 30-day view, Tbilisi | v0.4 | v0.5 |
|---|---|---|
| page (index.html, inlined JS + CSS), gz | 23.3 KB | 27.3 KB |
| first screen: requests / bytes, cold | 2 / 26.5 KB | 2 / 30.6 KB |
| cold drawn, none / Slow 4G (blocks cached) | 0.24 / 1.25 s | 0.40 / 1.23 s |
| warm drawn, none / Slow 4G; kept copy at (Slow 4G) | 0.24 / 1.20 s; 0.73 s | 0.23 / 1.18 s; 0.69 s |
| DO wall per view: 2nd browser / warm (etag) | 97 / 7 ms | 210 / 5 ms |
| first cold after a block-cache clear: DO wall; drawn none / Slow 4G | 0.81 s; 0.99 / 1.59 s | 1.70 s; 1.90 / 2.44 s |

The DO doubles on a cold 30-day view because of the exact channel split: hits that have a utm_medium are counted by
their medium, not by their referrer, which needs the referrer list once more under `utm_medium = ""` (a filter-set
block per day: ~460 ms core cold at 1M, ~28 ms warm; the blocks are cached in the DO like the day blocks, so it is
paid once per day). It only runs when the range has any utm_medium. Dropping it would count tagged social links
twice (Social by medium and by t.co).

DO CPU for long ranges (`/tmp/runs/v05/cpu.mjs`: block cache cleared, then the same view twice):

| dataset | view | cold core / wall | warm core / wall |
|---|---|---|---|
| 1M over 360 days (~3k events/day) | 12 months (month buckets) | 1.64 / 3.30 s | 0.28 / 0.69 s |
| | all time (360 days) | 1.50 / 3.00 s | 0.28 / 0.69 s |
| | custom 365 days | 1.48 / 2.65 s | 0.24 / 0.69 s |
| | channel list, 12 months | 1.35 / 2.37 s | 0.18 / 0.41 s |
| 1M in 30 days | 12 months / all time | 1.01 / 1.72 s; 0.96 / 1.59 s | 0.09 / 0.22 s; 0.09 / 0.14 s |
| blog year (114k events, 360 days) | 12 months / all time | 0.28 / 0.54 s; 0.28 / 0.59 s | 0.08 / 0.20 s |
| production shape (11 events) | 12 months / all time | 1 / 74 ms; 0 / 3 ms | 0 / 67 ms |

Far under the DO's 30 s CPU limit. A 12-month view on the 1M-a-year site, Slow 4G: 2.49 s cold (after a cache
clear), 1.18 s warm; on the blog year 1.30 / 1.20 s.

Gate (rebased on v0.4.1, 04fa88d):
- do-matrix `matrix: OK`: 40 strict runs, 0 diffs (v1 600 cases × 4 runs); the 2 lossy runs have acked = counted;
- worker-diff `OK`, 47/47 compares at 0 diffs: v1 vs Go v3 (400 cases incl. the new periods, custom ranges,
  granularity overrides, channel lists and parts), = `/api/query` 400/400, etag `same` 238/238, 400s 22/22, sites,
  export 12/12 days = the day totals (no token 401); Chrome through the dashboard's adapter, cold and warm, 0 diffs;
- access-test (v0.4.1 matrix + `sites` public, `export` owner-only): 4 configs, 0 fails;
- `core/tests/mutants.py` (HB_TS_ONLY, no Rust in the container): 19 new mutants (periods, buckets, channels, export), all
  caught (3 after adding `scripts/channels-check.ts` and the tail days to the export check); of the 22 earlier TS
  mutants 20 caught, the 2 MemoryStorage ones need core-diff, which TS-only mode skips;
- `scripts/local-proof.sh`: 9 / 3 / 3 / 1, v1 = `/api/query` on every period incl. custom, channels and cities;
- smoke (`bench/smoke.mjs`, 25 + 20 checks): 45/45 on 1M, 44/44 on production's shape (no non-Direct channel there),
  plus the site switcher on a 4-site Worker; motion (`bench/record.mjs`, + the "More → 12 months" step) 4/4 runs.

Portability: `channels.ts`, `export.ts` and `v1.ts` are platform-neutral (no CF types): they take query rows and the
`Storage` interface. On Vercel / Netlify (functions + a KV or Postgres store, no DO), the same plan runs in the
function; the second channel pass is one more query in the same call, and the export reads the day's segments
through the adapter's `Storage`. The Rust self-host needs the table in Rust (moving it into the core would leave one copy for every adapter)
and reads export records straight from its segment files with the core's own decoder; `sites` comes from its config file instead of `SITES`.
## v0.5 ingest track (branch `spikes/v05-ingest`, not deployed)
- **Bot filtering v2** (`napkin/BOTS.md`): the core drops a hit whose UA is empty, does not start with
  `Mozilla/`/`Opera/`, or holds one of 30 needles (reason `ua`), and a hit without the tracker's screen class
  `s` (reason `nojs`). On Cloudflare the Worker also drops hyperscaler ASNs (`request.cf.asn`, reason `asn`;
  `BOT_ASN=cloud` default, `strict` adds ~30 hosting ASNs, `off`). The Worker checks before the DO: a dropped
  hit costs no DO request. Counters per (15-minute slot, reason) ride the next accepted event's RPC (or go
  alone after 200 drops / 10 min) into the DO table `drops`; the overview returns `dropped: {today, period}`.
- **Ignore this browser:** the tracker sends nothing while `localStorage.humble_ignore` is set; the dashboard
  footer has a "Don't count this browser" toggle (same-origin only; elsewhere it shows the console line).
- **URL hygiene** (core, new data only): the host is lowercased, trailing slashes merged (`/a/` = `/a`), the
  query string dropped except params in `URL_PARAMS` (allow-list; `utm_*` are parsed as before, never kept in
  the path). The Go oracle applies the same rule (`oracle/hygiene.go`), and its generator now sends noisy URLs.
- **Page titles:** the tracker sends `document.title` (`t`) on full loads; the DO keeps `path → last title` in
  the side table `titles`, written only when a title changes and cached in memory. Path rows (path, entry,
  exit, realtime) carry `title`; the overview etag gets `.t<version>`. The dashboard shows the title with the
  path secondary.
- **Outbound links and downloads** (opt-in: `data-outbound`, `data-files` on the script tag): `links.js`
  (455 B gz, loaded only then) sends custom events "Outbound Link: Click" / "File Download" with `{url}`.
  `POST /api/v1/list` with `dim: "outbound" | "download"` lists the URLs (raw props are now groupable and
  filterable in the core; rollups step aside for them).
- **Mutants:** `core/tests/mutants.py` 77 of 82 caught (all 21 v0.5 mutants; the 5 survivors are the known equivalent ones).
- **Tracker:** 608 → 721 B gz (title, opt-in loader, ignore flag).

## v0.5 annotations (N4, branch `spikes/v05-notes`, not deployed)
Dated notes on the timeline ("post X published", "hit HN", "newsletter sent"), written by the owner on the chart or
by the owner's agent through MCP; shown as quiet markers under the bars (owner: dot, agent: diamond).
- **Storage:** table `notes` in the site's DO SQLite (`src/adapters/do/notes.ts`), written only on edit; a version
  counter (`notes_ver`) joins the overview etag as `.n<ver>` (`p` for the public copy).
- **API:** the overview carries the period's notes (no extra request); `GET|POST /api/v1/annotations`,
  `PATCH|DELETE /api/v1/annotations/<id>` (`src/adapters/cloudflare/notes.ts`; rules and validation in
  `src/core/notes.ts`). Token scope `annotate` (`hb_an_…`, `npx humble-analytics token create --scope annotate`): read + private
  notes, own notes only. Only the owner publishes; no key = public notes only. Caps: 280 chars, 10 per day, 5,000 per site.
- **MCP:** tools `annotations` and `annotate`; llms.txt and the skill carry the "find the cause, then one note" recipe.
- **Checks:** `scripts/notes-test.mjs` (56 checks, PUBLIC_DASHBOARD=true worker), `scripts/notes-mutants.py`,
  `access-matrix.mjs` (annotate column, annotation routes), `dashboard-solid/bench/notes.mjs` (phone shots + frame check).
  Screens: `docs/v05/notes-*.png`.
- **Budget:** nothing per pageview; one Worker + one DO request per edit; the overview grows by ~110 B gzip per note
  in the period. Page +2.9 KB gzip (the card and its form).

## v0.5 merged: agent query, raw files, notes, one scope model (branch `spikes/v05`, not deployed)
`spikes/v05-agentq` (MCP `query`, `raw_export`, per-day Parquet/NDJSON at `/api/v1/raw/<site>/<day>`)
and `spikes/v05-notes` merged into `spikes/v05`.
- **Scopes** (`src/core/scopes.ts`): every token reads aggregates; `annotate` (private notes, own only) and `raw`
  (per-visit day files, `raw_export`) are separate grants and combine (`annotate,raw`). Neither implies the other.
  Prefix `hb_an_` if the token may annotate, else `hb_ro_`; the scope lives on the server; unknown stored values
  fail closed to read. `npx humble-analytics token create --scope read|annotate|raw|annotate,raw` (`--raw` adds raw).
- **Installer default:** the agent token is `annotate` (private notes, its own only; only the owner publishes;
  Dima, 2026-11-30); the switch is `const AGENT_SCOPE = "annotate";` in `cli/humble.mjs` (`"read"`
  for aggregates only).
- **MCP:** 9 tools (sites, overview, list, realtime, export_day, query, raw_export, annotations, annotate).
- **Worker:** 231.6 KiB gzip (before the merge: 192.6; v0.4.1: 171.2), 7.7% of the Free 3 MB limit. Page 31.7 KB gzip, 2 requests
  on the first screen. Runbook: `docs/CUTOVER-v05.md` (rollback re-rehearsed with notes and tokens).

## Free plan ceiling (v0.2, D1)
**N ≈ 1.2M pageviews/month; D1 rows written hit 100k/day first.** Each event costs two writes: the log
insert and its trim. Next is Worker requests (100k/day, one per event) at ~2.4M. D1 reads, R2 operations,
R2 storage and compaction CPU are far from their limits (napkin/V02.md section 5). The cron uses 190 of
1,440 ticks a day, and step CPU is bounded by N and M rather than by traffic.

## Open problems
- **Step CPU against 10 ms:** p95 is under 8 ms, but seal, day-rollup and a few l0/merge steps reach
  12-25 ms of core (Worker load max 23, day rollups up to 25). Cloudflare tolerates occasional overruns
  in practice, but that is not guaranteed. A killed step commits nothing and the next tick redoes it
  (CAS + trash), so data stays correct, but a step that always overruns would never finish. Levers:
  a smaller M, and a day rollup built in two steps for days with many shards.
- **Late data re-seals:** the generator delivers 9,963 events up to 6 h late. Every late event re-opens a
  sealed shard and a day rollup (~28 seal/split and ~13 rollup steps per day instead of ~6 and 1). In
  production ts is the arrival time, so this is the pessimistic case.
- **The D1 write wall:** "drop" trim (per-day log tables) would halve writes. Whether D1 bills DROP TABLE
  as rows written is unverified, and drop mode was not run on v0.2.
- **Filtered views (FILTERED.md):**
  - Blocks are not cached in the DO: every cold browser recomputes them (~60-70 ms per day at 10M). A
    small block table in the DO's SQLite, keyed like the browser cache, would make repeat cold views
    nearly free.
  - Open-day blocks cost one more request per reload or poll that saw new events.
  - Queries blocks can't answer (props filters, groups on city/ref_path/os_version/utm_medium…) still
    scan raw columns, batched now.
  - The 10M numbers come from 7 days scaled by visitor replication (dictionaries don't grow), then
    extrapolated to 30 days.
- **Compaction at 10M:** the 10M replay shows step p95 10-11 ms and max 48-92 ms (pre-existing, not
  from this change).
- **Warm Slow 4G is round-trip bound (~3.5 s):** page → config → wasm → bundle. Caching config and the
  wasm locally would remove two of them.
- **R2 needs billing enabled:** a payment method on the account, even on the free tier. Without the
  R2 binding the adapter stores segments in the D1 `obj` table (1 MB chunks). That costs D1 writes and
  was not measured.
- **The Cache API works only on custom-domain routes:** on workers.dev every `/api/o/` miss is an R2
  Class B read (38 per cold 1M view). That is still far under 10M/month.
- **The wasm grew 37%** (119.8 KB gz).
- **Tail records travel as base64 JSON** (~190 B/event) and are not persisted in IndexedDB.

## v0.6 AI agents (branch `spikes/v06-agents`, not deployed)
Three traffic classes: **bots** (dropped at the edge, counted by reason and now by name: `ua/gptbot`), **AI agents**
(ran the page's JavaScript but are automated: a listed AI product or automated browser in the UA, a Web Bot Auth
`Signature-Agent`, or the tracker's `webdriver` / `ua-rewritten` signals; counted apart) and **humans** (the event
log; unchanged). Rules, lists, storage and limits: `napkin/AGENTS.md`; migration and rollback:
`docs/CUTOVER-v06-agents.md`.
- Tracker: sends webdriver visits with `w` (bit 1 webdriver, bit 2 a rewritten UA: `userAgentData` brands empty or of
  another version than the UA) instead of skipping them; localhost and DNT/GPC skips stay. 825 B gz (721 before).
- Worker: `classifyAgent` (src/core/traffic.ts) before the core; an agent goes to the DO's `agent()` RPC, which parses
  it with the core (URL hygiene, the site check) under a neutral UA and counts it in the side tables `agents` and
  `agent_v`. The ASN rule does not apply to agents. Lists: AgentCake (MIT) via `scripts/agent-lists.mjs`.
- API v1: `overview.agents`, `list` dims `agent`, `agent_page`, `agent_event` (+ `agent`). MCP: `ai_agents` in
  `overview`, the `agents` tool. Dashboard: the "AI agents" block under the lists.
