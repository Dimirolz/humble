# Spike: does humble need DuckDB? A naive pure-Go columnar store vs DuckDB

Curiosity spike, not product code. The app itself is untouched.

**Verdict: keep DuckDB.** The naive store is faster, smaller and trivially static on exactly the queries it was written for, and both engines are interactive at these sizes. Every new breakdown, funnel or retention query would then be our own code, and so would crash safety, compaction and mutable sessions, none of which exist in the prototype. Going without DuckDB only makes sense if the static-binary spike fails, or if a 96 MB binary and about 200 MiB of RSS turn out to be real problems. See [Opinion](#opinion).

## Results at a glance

4 vCPU AMD EPYC-Rome VM with 8 GiB RAM. One site out of four, holding 60% of the rows. "DuckDB" is DuckDB 2.0.0 through `duckdb/duckdb-go/v2` with default settings (all 4 threads). The range covers its two setups: `arrival` (humble's schema, ART index, chronological inserts) and `sorted` (no index, rows sorted by site and timestamp, its best case for zone maps). The naive store is single-threaded.

| | naive, 1M | DuckDB, 1M | naive, 10M | DuckDB, 10M |
|---|---|---|---|---|
| ingest, s | **4.7** | 19.6 – 21.4 | **32** | 117 – 163 |
| on disk, MiB | **31** | 83 – 136 | **308** | 682 – 1314 |
| RSS after open, MiB | **6** | 58 – 59 | **6** | 57 |
| RSS warm, after all queries, MiB | **38** | 193 – 198 | **248** | 704 – 932 |
| peak RSS during ingest, MiB (includes generator) | **123** | 374 – 564 | **1336** | 1513 – 1907 |
| open, ms | 75 | 41 – 56 | 84 | 38 – 80 |
| all queries once from cold, ms | **174** | 287 – 297 | **1412** | 2091 – 2511 |
| sum of 18 query p50s, 7d, ms | **9.6** | 95 – 109 | **95** | 386 – 653 |
| sum of 18 query p50s, 30d, ms | **35** | 127 – 174 | **359** | 1014 – 1515 |
| top pages, 30d, p50 / p95, ms | **0.9 / 1.3** | 6.3 / 16 – 13 / 24 | **5.8 / 15** | 46 / 62 – 55 / 68 |
| UTM join, 30d, p50 / p95, ms | **8.4 / 17** | 44 / 58 – 46 / 61 | **90 / 97** | 352 / 394 – 729 / 897 |
| filtered (country + path), 30d, p50 / p95, ms | **2.7 / 4.6** | 4.7 / 17 – 5.7 / 15 | 27 / 39 | **26 / 35** – 45 / 59 |
| 1 s flush, append only, p50, ms | 66 | **29 – 33** | 269 | **25 – 31** |
| 1 s flush with 600 session UPDATEs, p50, ms | not implemented | 1019 – 1150 | not implemented | 3267 – 3297 |
| binary size, MB | **4.8**, static, no CGO | 96 (49 on humble's pinned driver), CGO | | |

10M did not run out of RAM; the highest peak was 1.9 GiB. Full per-query median and p95 tables are in [Per-query latency](#per-query-latency).

**Reading these numbers:**
- Two complete runs on this VM differed by about 20% on ingest and on some latencies, so treat smaller gaps as noise.
- Peak ingest RSS includes the generator's own day buffers. The naive 10M peak is mostly its in-memory UUID dictionaries.
- Cold runs are best-effort. `/proc/sys/vm/drop_caches` is read-only here, so `run.sh` evicts each data file with `posix_fadvise` through `dd`.
- The naive store never evicts decoded columns, so its warm RSS grows with whatever has been queried.
- DuckDB re-plans each query through `database/sql`, as humble does. That costs about 2 ms even on trivial queries and explains much of the gap at 1M.

## Research

Stars and activity come from the GitHub API on 2026-11-07. Fit is my judgment. Only zstd and roaring were actually run in this spike.

| Project | What it is | Maturity and maintenance | Fit for humble |
|---|---|---|---|
| [klauspost/compress](https://github.com/klauspost/compress) | zstd and others, pure Go | 5.7k stars, v1.20.3 (2026-10), active | **Used.** Solid choice for column compression |
| [RoaringBitmap/roaring](https://github.com/RoaringBitmap/roaring) | Compressed bitmaps | 3.0k stars, v2.30 (2026-10), active | Measured below. Worth it only for selective filters at larger scale |
| [parquet-go/parquet-go](https://github.com/parquet-go/parquet-go) | Parquet read and write, pure Go | 800 stars, v0.32 (2026-08), active, pre-1.0 | Good if files must be open or readable by other tools. It is a file format, not a query engine |
| [xitongsys/parquet-go](https://github.com/xitongsys/parquet-go) | Older Parquet library | 1.4k stars, last release 2021 | No, use parquet-go/parquet-go |
| [apache/arrow-go](https://github.com/apache/arrow-go) | Arrow memory format, compute kernels, Parquet | 416 stars, v18.8 (2026-09), active, Apache project | Heavy dependency for what we would use. No planner or storage layer |
| [polarsignals/frostdb](https://github.com/polarsignals/frostdb) | Embedded columnar DB on Arrow and Parquet | 1.6k stars, last main commit 2026-01, no releases. README says "not production-ready". Polar Signals [built a replacement](https://www.polarsignals.com/blog/posts/2025/06/18/new-database) and [joined Dash0](https://www.polarsignals.com/blog/posts/2026/08/17/polar-signals-is-joining-dash0) | The closest idea, but a risky thing to depend on, and it has no updates or deletes |
| [kelindar/column](https://github.com/kelindar/column) | In-memory columnar store with bitmap indexes | 1.5k stars, last release 2023, last push 2025-06 | In-memory only, looks dormant |
| [FeatureBaseDB/featurebase](https://github.com/FeatureBaseDB/featurebase) (Pilosa) | Bitmap index database | Archived 2024-02 | No |
| [0xReLogic/River](https://github.com/0xReLogic/River) | "Petabyte-grade" OLAP in pure Go | 1 star, last push 2025-08 | No |
| [dolthub/go-mysql-server](https://github.com/dolthub/go-mysql-server) | MySQL-compatible SQL engine, pure Go | 2.7k stars, active | Could put SQL on a custom store, but it is row-at-a-time and not an OLAP executor |
| [chdb-io/chdb-go](https://github.com/chdb-io/chdb-go) | Embedded ClickHouse bindings | 146 stars, active | CGO and a very large library, so no gain over DuckDB |
| [duckdb/duckdb-go](https://github.com/duckdb/duckdb-go) | Official DuckDB driver | 313 stars, v2.20000 (2026-10), active | The current driver. **`marcboeker/go-duckdb`, which humble pins, was archived in 2025** |

I found no maintained, embeddable, pure-Go OLAP engine with SQL that would be a drop-in replacement. Going pure Go therefore means writing the engine ourselves.

## Prototype design

`store/` has 1,088 lines (`store.go` 638, `query.go` 450), well past the "few hundred" target, and it is still not feature-complete.

- **Layout:** one immutable file per (table, site, UTC day), with rows sorted by timestamp. `site_id` is implicit in the file name, so a site filter costs nothing.
- **Strings:** global append-only dictionaries in `dict.log`, stored as uint16 or uint32 codes. A uint16 column errors out on overflow instead of widening.
- **UUIDs:** dense uint32 codes. The UUID-to-code map exists only for a writer, so a read-only process does not pay for it. That map is the main RAM cost during ingest.
- **Files:** a header with a column directory, then one zstd block per column. Timestamps are delta + varint, everything else is raw little-endian before zstd.
- **Reads:** columns are decompressed lazily on first use and cached forever.
- **Queries:** hand-written single-threaded loops. Group-by uses dense arrays indexed by code, and distinct counts use bitsets, so uniques are exact rather than HyperLogLog.
- **Writes:** `Flush` fsyncs dictionaries first, then rewrites each touched day and renames it into place.

**Bitmaps:** not needed at this scale. On the filtered query, a roaring index over two columns against a plain scan:

| rows in site | scan | roaring | index size |
|---|---|---|---|
| 660k | 1.06 ms | 0.30 ms | 3.2 MiB |
| 6.0M | 9.6 ms | 0.48 ms | 21.7 MiB |

Roaring is 20x faster at 10M, but it adds an index to build and rewrite on every flush, and it helps only equality filters.

**Not implemented:** WAL (rows are durable only after `Flush`), session updates, compaction, retention, eviction, checksums, parallel scans, SQL, and any query outside the benchmark. Crash safety is by design only. No crash or concurrency test has been run on it.

## Data

`gen/` is deterministic (fixed seed, one RNG per site-day) and streams one day at a time.

- 30 days from 2025-01-01, four sites with 60/25/10/5% of traffic, and a weekly and daily rhythm.
- About 2,000 Zipf-distributed paths, 200 referrer hosts, 60 countries and 400 cities.
- Sessions of 1–10 pageviews with a 45% bounce rate, and UTM on 6% of sessions.
- `user_id` rotates daily, as humble's salted hash does.
- 1M pageviews produce about 397k sessions and 232k user IDs; 10M produce about 4M sessions.

`sessions` holds its final state, as if humble's UPDATEs had already been applied.

## Benchmark method

- SQL comes from `services/analytics.go`, with two changes: an added `site_id` predicate and a title tie-break for deterministic ordering.
- Limits are 10 for pages, referrers and countries, and 5 for browsers and devices.
- Each phase runs in its own process, so RSS and cold numbers are real.
- Warm latency: one discarded run, then 100 runs at 1M and 30 at 10M.
- Ingest time excludes the generator. It includes fsync for the naive store and `CHECKPOINT` for DuckDB.
- **1 s flush:** 1,000 events and 400 new sessions into the newest day, then humble's real UPDATE transaction with 600 rows. The naive store has no update path, so it runs only the appends. There were 30 batches at 1M and 10 at 10M; the first naive batch loads the UUID map, which explains its 1,866 ms p95 at 10M.
- `duck18` is humble's exact pin (`marcboeker/go-duckdb` v1.8.3, DuckDB 1.1.3), run at 1M only. `-t1` rows re-run the queries with `threads=1`.

### Result check

`cmd/report` compares every result set with the naive store's, strictly except for columns that depend on `approx_count_distinct`.

All 36 result sets match on every strict column, for every DuckDB label, at both sizes. `unique_visitors_exact` confirms the naive distinct count against DuckDB's `COUNT(DISTINCT)`.

**An earlier run was wrong and has been thrown away.** My generator reused session IDs across days (`seq<<20` overlapped `day<<32`), which doubled rows in DuckDB's join. My first check missed it because it treated the whole UTM query as approximate, so it reported no differences. The generator is fixed and has a uniqueness test (`gen/gen_test.go`), the check is now per-column, and every number here comes from the corrected rerun. The bug had inflated DuckDB's UTM join: `sorted` at 30d went from 2,578 ms to 729 ms at 10M.

### Exact commands

```sh
sudo apt-get install -y golang-go gcc g++ make   # go.mod fetches the toolchain
cd spikes/go-columnar
./build.sh                                       # bin/naive (CGO_ENABLED=0), bin/duck, bin/duck18
go test ./gen
RUNS=100 MICRO=30 ./run.sh 1000000 /path/results/r1m /path/data/d1m
RUNS=30 MICRO=10 SKIP_PIN=1 ./run.sh 10000000 /path/results/r10m /path/data/d10m
STORE_DIR=/path/data/d1m/naive go test ./store -bench Filter -run '^$' -benchtime 2000x -v
```

`run.sh` writes `report.md` into the results directory. The copies from this run are in `results/`.

## Opinion

**Where the naive store wins:**
- It is 4–5x faster to ingest, and takes 2–4x less disk and 3–5x less warm RSS.
- Query p50 sums are 3–11x lower, and that is single-threaded against 4 DuckDB threads.
- The binary is 20x smaller, static, with no CGO and a build that takes seconds.
- Uniques are exact and cheap. DuckDB's `approx_count_distinct` was off by up to 7% at 10M and up to 12% on UTM rows at 1M, and on humble's pinned version by up to 33%.

**Where it loses or ties:**
- **Flush cost:** it rewrites the whole day, which is 2x slower than DuckDB's append at 1M and about 10x slower at 10M (269 ms against 25–31 ms), and the gap grows with day size. Fixing that means level-0 files and compaction, which is real storage-engine work.
- **Filtered query:** no gain at 10M (27 ms against 26 ms on DuckDB `arrival`).
- **Open time:** no better than DuckDB's, because it reads dictionaries and part headers.
- **Perceived speed:** the 30d dashboard costs about 35 ms against about 130–170 ms at 1M, summed sequentially. A person will not notice that difference. At 10M it is about 0.4 s against 1–1.5 s, which is the first size where it might show.

**What the speed actually comes from:** mostly being hard-coded for these queries and having no planner. A site's data is already isolated, and there is no SQL or vectorized machinery to pay for. That advantage shrinks with every feature added.

**What we would keep paying for:**

| Feature | With DuckDB | With the naive store |
|---|---|---|
| New breakdown or ad-hoc filter | Edit a SQL string | New Go code, plus a new column if one is needed, at uint16/uint32 widths chosen up front |
| Joins and window functions | Already there. The UTM query is about 13 lines of SQL | 80 lines of Go for that one query, with an assumption that sessions last under a day |
| Funnels, retention, cohorts | SQL window functions | Each one is a small custom executor |
| Session updates | Works today, though slowly (below) | Needs a redesign: in-memory open sessions plus a WAL, or deriving sessions from events |
| Concurrent writes and reads | Handled by the engine | Single writer, with snapshots written by hand and untested |
| Compaction, retention, deletes (GDPR) | `DELETE`, `CHECKPOINT` | All unwritten |
| Crash safety | WAL and checksums, tested by a whole project | Rename + fsync, untested, and no WAL |
| Schema evolution and format migrations | `ALTER TABLE` | Our own versioning, forever |
| Debugging data | Any SQL shell | Write a tool first |

As a side point, the hidden bug above is what this looks like in practice. A join-multiplication error surfaced only because two engines disagreed, and a home-grown store would have no second engine to disagree with it.

**Is "no DuckDB" sensible?** Not as a default. humble's edge as an analytics product is in the questions it can answer, and DuckDB makes those cheap. The real savings are deployment ones: binary size, CGO, and RSS on a tiny VPS.

I would reconsider in two cases:
- The static-binary spike concludes DuckDB cannot ship acceptably.
- humble deliberately freezes itself as a fixed dashboard that will never need ad-hoc analysis.

In either case I would not grow this prototype as it stands. I would build it on a real write path (WAL plus level-0 files) and budget for a storage engine as an ongoing commitment.

## Findings for humble, whichever way this goes

1. **Session UPDATEs are the write bottleneck.** With 600 updates, a flush takes about 1 s at 1M and about 3.3 s at 10M, against about 30 ms for the appends alone. At 10M the batch takes longer than the 1 s tick in `buffer/buffer.go`, so it would fall behind under that load. The likely cause is `session_id` having no index, but I did not test that. Making sessions append-only or deriving them from events would be worth testing.
2. **`marcboeker/go-duckdb` is archived.** Moving to `duckdb/duckdb-go/v2` gives a newer DuckDB. On this workload the sum of p50s at 30d improved from 320 ms to 174 ms, with the same schema and insert order. It also cut `approx_count_distinct` error on daily uniques from up to 33% to under 7%.
3. **Dashboard queries have no `site_id` filter,** so `services/analytics.go` mixes all sites together.
4. **The UTM queries don't exclude empty values.** `COALESCE(utm_campaign, '(none)')` does not catch `''`, and humble writes `''`, so on this data an empty campaign is the top row with 97% of views.

**Unexplained:** at 10M, DuckDB `arrival` with the index was faster than `sorted` over most queries (386 ms against 653 ms on 7d), although `sorted` should suit zone maps better. It also ingested faster, though `sorted` did use four times as many appender batches. I did not investigate either.

## Per-query latency

Sum rows add up p50s sequentially. The dashboard actually sends its queries concurrently over HTTP, which this does not measure.

### 1M pageviews

| engine | rows | ingest s | k rows/s | disk MiB | RSS after ingest MiB | peak RSS ingest MiB | open ms | first query ms | cold, all queries ms | RSS after open MiB | RSS warm MiB | Go heap warm MiB | 1s-flush append p50/p95 ms | 1s-flush with session updates p50/p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 1000135 | 4.73 | 212 | 30.8 | 40 | 123 | 74.9 | 15.68 | 173.7 | 6 | 38 | 26 | 65.5 / 115.2 | 95.8 / 114.7 |
| duck-arrival-idx-t1 | - | - | - | - | - | - | 61.1 | 33.34 | 469.2 | 56 | 237 | 0 | - / - | - / - |
| duck-arrival-idx | 1000135 | 19.58 | 51 | 135.5 | 416 | 564 | 56.0 | 21.98 | 296.7 | 59 | 198 | 0 | 29.2 / 42.3 | 1019.3 / 1217.7 |
| duck-sorted-t1 | - | - | - | - | - | - | 44.9 | 39.09 | 289.8 | 58 | 168 | 0 | - / - | - / - |
| duck-sorted | 1000135 | 21.43 | 47 | 82.8 | 232 | 374 | 40.7 | 24.87 | 287.1 | 58 | 193 | 0 | 32.8 / 51.2 | 1150.0 / 1394.2 |
| duck18-arrival-idx-t1 | - | - | - | - | - | - | 8.5 | 41.16 | 878.1 | 27 | 160 | 0 | - / - | - / - |
| duck18-arrival-idx | 1000135 | 25.57 | 39 | 124.5 | 164 | 298 | 9.8 | 16.31 | 419.0 | 25 | 207 | 0 | 25.2 / 33.0 | 898.0 / 1180.4 |

Warm latency, p50 / p95 in ms.

| query | naive | duck-arrival-idx-t1 | duck-arrival-idx | duck-sorted-t1 | duck-sorted | duck18-arrival-idx-t1 | duck18-arrival-idx |
|---|---|---|---|---|---|---|---|
| total_pageviews/7d | 0.09 / 0.12 | 3.85 / 6.06 | 3.54 / 5.91 | 1.94 / 2.43 | 2.33 / 3.67 | 3.91 / 13.08 | 2.34 / 3.86 |
| unique_visitors/7d | 0.56 / 0.67 | 5.14 / 15.99 | 4.23 / 13.29 | 3.16 / 4.78 | 3.58 / 8.12 | 9.33 / 19.90 | 4.89 / 11.93 |
| unique_visitors_exact/7d | 0.54 / 0.64 | 7.42 / 18.18 | 6.19 / 14.96 | 5.07 / 15.36 | 7.04 / 15.93 | 7.79 / 18.63 | 5.28 / 8.88 |
| sessions/7d | 0.20 / 0.32 | 2.16 / 3.03 | 2.52 / 4.03 | 1.58 / 2.32 | 2.17 / 7.74 | 1.84 / 2.32 | 1.91 / 3.94 |
| bounce_rate/7d | 0.20 / 0.26 | 2.79 / 4.14 | 3.19 / 4.82 | 2.07 / 2.69 | 2.78 / 8.80 | 2.42 / 6.79 | 2.18 / 2.90 |
| avg_duration/7d | 0.20 / 0.32 | 2.79 / 3.76 | 3.23 / 4.06 | 1.92 / 2.19 | 2.31 / 6.09 | 3.04 / 5.83 | 2.17 / 3.13 |
| views_per_visit/7d | 0.09 / 0.13 | 2.65 / 3.68 | 3.16 / 3.94 | 2.13 / 3.34 | 2.13 / 3.56 | 2.87 / 3.88 | 2.09 / 2.63 |
| top_pages/7d | 0.67 / 0.95 | 7.00 / 17.31 | 6.02 / 14.48 | 5.13 / 15.66 | 5.24 / 13.71 | 16.34 / 32.27 | 8.60 / 18.63 |
| top_referrers/7d | 0.29 / 0.38 | 6.54 / 16.82 | 5.12 / 14.50 | 4.53 / 14.18 | 4.29 / 8.10 | 11.89 / 22.00 | 7.85 / 16.43 |
| top_countries/7d | 0.06 / 0.10 | 4.35 / 14.65 | 3.92 / 13.12 | 3.41 / 4.94 | 3.33 / 5.10 | 4.58 / 9.52 | 4.09 / 12.67 |
| browsers/7d | 0.08 / 0.12 | 4.54 / 13.84 | 3.97 / 10.14 | 3.54 / 5.06 | 3.21 / 4.11 | 4.38 / 14.16 | 4.28 / 11.90 |
| devices/7d | 0.08 / 0.11 | 4.57 / 14.36 | 4.32 / 14.21 | 3.37 / 5.45 | 3.15 / 9.62 | 4.64 / 11.29 | 4.03 / 5.86 |
| pageviews_per_day/7d | 0.99 / 1.09 | 7.05 / 17.60 | 5.93 / 13.69 | 4.82 / 13.35 | 4.99 / 14.53 | 5.82 / 16.83 | 3.57 / 5.42 |
| pageviews_per_hour/7d | 1.15 / 1.41 | 7.33 / 17.00 | 5.52 / 14.13 | 5.17 / 14.61 | 4.80 / 10.48 | 10.35 / 22.98 | 7.08 / 15.47 |
| visitors_per_day/7d | 0.54 / 0.68 | 7.64 / 18.23 | 6.41 / 15.93 | 5.94 / 15.65 | 5.38 / 13.95 | 10.23 / 21.17 | 6.37 / 17.45 |
| bounce_per_day/7d | 0.30 / 0.37 | 4.05 / 9.04 | 4.26 / 5.76 | 3.96 / 13.59 | 3.31 / 7.59 | 3.33 / 5.02 | 2.52 / 3.07 |
| filtered_country_path/7d | 0.66 / 0.86 | 4.60 / 14.33 | 4.15 / 6.79 | 3.34 / 9.36 | 3.07 / 3.97 | 4.66 / 12.17 | 2.97 / 5.01 |
| utm_campaigns_join/7d | 2.86 / 5.88 | 40.21 / 55.04 | 32.82 / 50.79 | 37.91 / 52.48 | 32.23 / 47.05 | 62.43 / 70.53 | 43.42 / 67.94 |
| total_pageviews/30d | 0.39 / 0.51 | 10.89 / 21.74 | 5.55 / 14.17 | 3.25 / 4.59 | 2.69 / 4.15 | 10.86 / 21.38 | 5.18 / 13.76 |
| unique_visitors/30d | 2.30 / 2.81 | 17.36 / 30.19 | 8.48 / 18.54 | 7.08 / 17.02 | 4.59 / 12.71 | 36.55 / 47.63 | 14.79 / 22.01 |
| unique_visitors_exact/30d | 2.21 / 2.70 | 28.59 / 43.40 | 17.23 / 26.69 | 15.94 / 27.18 | 10.50 / 20.60 | 32.98 / 56.54 | 18.68 / 25.02 |
| sessions/30d | 0.88 / 1.27 | 4.54 / 14.49 | 3.83 / 7.62 | 1.46 / 2.02 | 1.48 / 2.15 | 4.26 / 7.87 | 2.01 / 5.96 |
| bounce_rate/30d | 0.90 / 1.22 | 6.20 / 16.58 | 4.42 / 12.88 | 2.73 / 4.44 | 2.39 / 7.81 | 5.48 / 13.48 | 2.50 / 5.74 |
| avg_duration/30d | 1.25 / 1.34 | 5.64 / 15.50 | 4.10 / 10.64 | 1.97 / 2.25 | 1.90 / 2.37 | 5.66 / 15.13 | 2.70 / 6.30 |
| views_per_visit/30d | 1.23 / 1.58 | 5.40 / 15.22 | 4.01 / 12.72 | 1.98 / 2.86 | 1.87 / 2.18 | 5.24 / 14.68 | 3.31 / 7.96 |
| top_pages/30d | 0.94 / 1.28 | 19.95 / 32.12 | 13.07 / 23.64 | 8.66 / 19.41 | 6.30 / 16.31 | 47.99 / 67.52 | 19.03 / 30.47 |
| top_referrers/30d | 1.09 / 1.31 | 20.57 / 32.29 | 11.79 / 21.16 | 8.94 / 18.88 | 5.38 / 14.51 | 42.49 / 57.19 | 16.51 / 30.15 |
| top_countries/30d | 0.16 / 0.25 | 7.78 / 18.44 | 6.38 / 16.48 | 5.09 / 14.73 | 3.54 / 6.49 | 9.83 / 20.81 | 5.42 / 16.14 |
| browsers/30d | 0.32 / 0.42 | 7.71 / 17.49 | 5.44 / 14.62 | 4.58 / 13.43 | 3.43 / 5.87 | 11.51 / 23.57 | 5.94 / 15.92 |
| devices/30d | 0.31 / 0.36 | 7.92 / 17.86 | 5.29 / 15.16 | 5.42 / 15.82 | 3.40 / 9.58 | 13.96 / 24.48 | 5.66 / 15.19 |
| pageviews_per_day/30d | 4.05 / 13.74 | 22.16 / 33.88 | 9.35 / 16.33 | 14.30 / 25.89 | 6.91 / 16.32 | 22.18 / 34.45 | 8.39 / 15.56 |
| pageviews_per_hour/30d | 4.61 / 14.26 | 25.69 / 42.77 | 9.59 / 19.50 | 16.29 / 25.70 | 8.16 / 16.31 | 45.40 / 59.63 | 15.98 / 28.79 |
| visitors_per_day/30d | 2.26 / 4.98 | 26.15 / 40.58 | 10.40 / 19.24 | 16.92 / 28.34 | 8.38 / 18.71 | 39.55 / 50.03 | 21.98 / 42.24 |
| bounce_per_day/30d | 0.90 / 1.24 | 14.11 / 25.11 | 5.75 / 15.23 | 7.47 / 18.57 | 5.25 / 11.82 | 11.32 / 19.09 | 5.05 / 13.88 |
| filtered_country_path/30d | 2.71 / 4.63 | 13.02 / 23.50 | 5.67 / 14.78 | 7.63 / 18.16 | 4.73 / 16.53 | 15.99 / 26.23 | 9.79 / 22.40 |
| utm_campaigns_join/30d | 8.44 / 16.82 | 99.02 / 141.94 | 43.92 / 57.89 | 86.03 / 105.26 | 46.30 / 60.61 | 252.07 / 281.41 | 156.99 / 227.12 |
| **sum of p50s, 7d** | **9.6** | **124.7** | **108.5** | **99.0** | **95.3** | **169.8** | **115.7** |
| **sum of p50s, 30d** | **35.0** | **342.7** | **174.3** | **215.7** | **127.2** | **613.3** | **319.9** |

### 10M pageviews

| engine | rows | ingest s | k rows/s | disk MiB | RSS after ingest MiB | peak RSS ingest MiB | open ms | first query ms | cold, all queries ms | RSS after open MiB | RSS warm MiB | Go heap warm MiB | 1s-flush append p50/p95 ms | 1s-flush with session updates p50/p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 10000101 | 32.02 | 312 | 307.7 | 349 | 1336 | 83.5 | 71.59 | 1411.6 | 6 | 248 | 238 | 269.0 / 1866.3 | 272.0 / 292.2 |
| duck-arrival-idx-t1 | - | - | - | - | - | - | 35.8 | 351.39 | 4573.4 | 56 | 999 | 0 | - / - | - / - |
| duck-arrival-idx | 10000101 | 116.96 | 86 | 1314.0 | 1179 | 1907 | 37.8 | 165.20 | 2090.7 | 57 | 932 | 0 | 30.9 / 87.4 | 3296.5 / 4315.9 |
| duck-sorted-t1 | - | - | - | - | - | - | 89.2 | 264.60 | 4094.1 | 50 | 620 | 0 | - / - | - / - |
| duck-sorted | 10000101 | 162.53 | 62 | 682.3 | 929 | 1513 | 79.6 | 75.14 | 2511.4 | 57 | 704 | 0 | 24.5 / 35.4 | 3267.1 / 3552.7 |

Warm latency, p50 / p95 in ms.

| query | naive | duck-arrival-idx-t1 | duck-arrival-idx | duck-sorted-t1 | duck-sorted |
|---|---|---|---|---|---|
| total_pageviews/7d | 0.90 / 1.25 | 29.46 / 39.59 | 10.02 / 13.84 | 6.92 / 18.23 | 4.65 / 15.71 |
| unique_visitors/7d | 5.44 / 15.62 | 36.13 / 45.15 | 12.85 / 21.70 | 15.03 / 26.45 | 12.40 / 26.69 |
| unique_visitors_exact/7d | 5.31 / 15.14 | 81.62 / 90.13 | 29.19 / 39.49 | 55.72 / 71.67 | 52.05 / 72.58 |
| sessions/7d | 2.90 / 4.01 | 10.51 / 19.44 | 4.82 / 14.78 | 3.81 / 4.74 | 4.28 / 20.18 |
| bounce_rate/7d | 2.06 / 2.96 | 12.47 / 22.69 | 6.25 / 14.98 | 5.78 / 15.24 | 6.57 / 16.78 |
| avg_duration/7d | 2.02 / 3.05 | 11.76 / 22.15 | 6.72 / 13.66 | 5.33 / 15.60 | 2.94 / 8.36 |
| views_per_visit/7d | 1.97 / 2.61 | 11.65 / 21.51 | 6.79 / 12.61 | 4.82 / 17.05 | 3.05 / 21.25 |
| top_pages/7d | 1.66 / 2.83 | 39.80 / 51.64 | 15.65 / 25.91 | 18.10 / 28.78 | 15.71 / 38.51 |
| top_referrers/7d | 2.60 / 3.18 | 37.51 / 47.47 | 14.16 / 17.50 | 16.92 / 28.13 | 15.61 / 32.38 |
| top_countries/7d | 0.36 / 0.59 | 15.54 / 27.30 | 7.67 / 17.74 | 8.92 / 20.63 | 8.24 / 21.66 |
| browsers/7d | 0.71 / 0.85 | 15.63 / 26.11 | 8.09 / 17.35 | 9.29 / 21.21 | 9.02 / 20.89 |
| devices/7d | 0.70 / 1.08 | 16.90 / 27.59 | 7.42 / 17.48 | 11.99 / 24.00 | 6.67 / 18.62 |
| pageviews_per_day/7d | 9.45 / 20.14 | 54.34 / 58.81 | 16.79 / 23.77 | 28.09 / 42.77 | 23.71 / 38.67 |
| pageviews_per_hour/7d | 10.21 / 19.99 | 54.95 / 58.36 | 18.37 / 28.07 | 27.66 / 39.28 | 30.11 / 54.87 |
| visitors_per_day/7d | 5.67 / 10.80 | 64.74 / 73.68 | 19.76 / 27.23 | 33.40 / 44.80 | 32.70 / 62.72 |
| bounce_per_day/7d | 2.70 / 3.17 | 22.46 / 32.77 | 11.77 / 21.01 | 13.15 / 23.91 | 20.33 / 33.34 |
| filtered_country_path/7d | 6.53 / 13.50 | 25.70 / 38.23 | 11.58 / 16.25 | 13.69 / 24.36 | 11.90 / 32.91 |
| utm_campaigns_join/7d | 33.73 / 65.09 | 650.56 / 838.13 | 177.56 / 711.36 | 467.76 / 564.37 | 392.70 / 503.23 |
| total_pageviews/30d | 4.45 / 12.01 | 101.20 / 121.04 | 28.76 / 43.64 | 14.96 / 40.17 | 18.84 / 31.91 |
| unique_visitors/30d | 23.16 / 36.00 | 158.21 / 196.77 | 44.34 / 55.20 | 61.16 / 64.02 | 47.04 / 65.35 |
| unique_visitors_exact/30d | 22.86 / 34.38 | 506.18 / 579.36 | 111.89 / 126.65 | 396.79 / 545.73 | 169.55 / 188.08 |
| sessions/30d | 8.69 / 18.17 | 29.95 / 41.53 | 10.48 / 21.85 | 3.02 / 5.25 | 3.31 / 20.09 |
| bounce_rate/30d | 10.27 / 18.54 | 40.12 / 58.15 | 14.69 / 24.92 | 9.89 / 20.49 | 11.71 / 36.25 |
| avg_duration/30d | 8.89 / 17.77 | 36.22 / 46.74 | 14.64 / 21.41 | 6.91 / 16.57 | 9.68 / 19.86 |
| views_per_visit/30d | 8.68 / 18.82 | 34.83 / 46.28 | 12.51 / 22.76 | 6.68 / 17.79 | 6.84 / 26.29 |
| top_pages/30d | 5.76 / 14.82 | 170.97 / 187.75 | 54.69 / 68.47 | 66.14 / 84.02 | 46.17 / 62.42 |
| top_referrers/30d | 10.70 / 21.20 | 162.24 / 170.63 | 52.26 / 58.37 | 63.00 / 68.37 | 44.96 / 59.61 |
| top_countries/30d | 1.82 / 2.86 | 57.68 / 61.53 | 19.42 / 24.48 | 17.82 / 28.54 | 18.13 / 32.80 |
| browsers/30d | 3.18 / 3.83 | 59.15 / 71.31 | 18.87 / 25.42 | 18.77 / 30.35 | 21.31 / 40.57 |
| devices/30d | 3.24 / 3.61 | 60.41 / 66.40 | 19.40 / 23.72 | 19.40 / 29.68 | 20.95 / 35.99 |
| pageviews_per_day/30d | 40.57 / 51.31 | 205.26 / 218.52 | 69.34 / 78.50 | 110.61 / 135.18 | 83.81 / 96.40 |
| pageviews_per_hour/30d | 53.61 / 56.90 | 207.56 / 225.88 | 67.88 / 77.95 | 117.78 / 129.77 | 90.68 / 97.37 |
| visitors_per_day/30d | 24.01 / 33.68 | 268.32 / 295.50 | 69.47 / 80.81 | 142.10 / 161.05 | 105.73 / 119.97 |
| bounce_per_day/30d | 12.25 / 22.71 | 98.47 / 115.25 | 27.24 / 38.21 | 55.50 / 59.67 | 41.93 / 64.62 |
| filtered_country_path/30d | 27.01 / 38.50 | 98.75 / 137.21 | 26.11 / 35.25 | 52.50 / 62.87 | 45.38 / 59.00 |
| utm_campaigns_join/30d | 90.15 / 96.95 | 1284.84 / 1467.30 | 352.31 / 394.32 | 986.88 / 1444.62 | 728.61 / 896.88 |
| **sum of p50s, 7d** | **94.9** | **1191.7** | **385.5** | **746.4** | **652.6** |
| **sum of p50s, 30d** | **359.3** | **3580.4** | **1014.3** | **2149.9** | **1514.6** |
