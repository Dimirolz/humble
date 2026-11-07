# Spike v2: an own pure-Go analytics store, built and kept correct by an agent, vs DuckDB

Question: can an agent build a richer own store **and keep it correct**, with tests it runs itself? And how
does it compare with DuckDB on features and speed? The whole thing was built in one session by one agent;
see [JOURNAL.md](JOURNAL.md) for the timeline, every bug and which mechanism caught it, and the open doubts.

## Design

- **Raw event log is the only source of truth** (`store/log.go`). Append-only segments
  `<seq>-<baseLSN>.seg`, header `HMBLLOG1`, frames `[len u32][crc32c u32][payload]`, kinds event / tombstone /
  seal. A group-commit writer batches fsyncs, and `Append` returns only after its batch is fsynced. If an fsync
  fails, the store stops (no retry, after fsyncgate). Recovery truncates a torn tail of the **last** segment only
  (the bytes are kept as `.torn-<off>`); a bad frame in a sealed segment or a missing sequence number is
  `ErrCorrupt` (fail closed). Sealed segments are zstd-compressed.
- **Derived columnar parts** per (site, UTC day) (`store/part.go`): `parts/<hexsite>/<day>-<gen>.col`, versioned
  header (PartVersion 2; v1 files are read and upgraded), per-section CRC32C, zstd columns, lazily decoded into a
  byte-budget LRU. A part is a **pure function of that day's events** sorted by (user, ts, lsn), so
  "derived == fresh rebuild" is a byte comparison (SHA-256). Files are written to a temp file, fsynced and renamed,
  and the directory is fsynced. `MANIFEST` (JSON + CRC: watermark, generation, parts, tombstones) is written
  atomically, last.
- **Sessions are computed, never updated** (`store/mem.go`, `store/stitch.go`). Gap > 30 min starts a new session
  per (site, user). Each part stores its day's session fragments. Sessions crossing midnight are stitched at read
  time, so a part never changes because of the next day's events. Queries and compaction both read through the
  same merged view (part + unflushed tail).
- **One generic query engine** (`store/query.go`, `store/analysis.go`). Filters `eq/neq/in/contains/prefix` on
  any dimension, AND-combined, including `entry_page`, `exit_page` and `prop:<key>`. Group by any dimension or
  `time:hour|day|week` in the site's timezone (local wall clock, DST-correct, weeks start Monday). Metrics:
  pageviews, visitors, sessions, bounce rate, avg session duration, views per session, custom event counts.
  Dashboard breakdowns are config (`benchq.Dashboard`), not code. Also period comparison, realtime (last 5 min
  including the unflushed tail), funnels, weekly retention cohorts.
- **Lifecycle**: `DeleteSite` and `DropBefore` (retention) write a tombstone to the log; queries hide covered
  events at once. `GCLog` physically rewrites log segments, and the next compaction drops the covered parts.
  Compaction of many small batches is just compaction (no merge tree needed: one part per site-day).
- **Oracle**: `oracle/` (its own go.mod; only package with cgo) runs every feature as DuckDB SQL over the same
  events, with sessions derived by window functions. It links the prebuilt `libduckdb.so` dynamically
  (`-tags=duckdb_use_lib`). The store package and its tests are `CGO_ENABLED=0`; `bin/hstore` is static.

### Semantics I chose (no oracle can check these; see JOURNAL)

- visitors = distinct user among matching pageviews; sessions = sessions with ≥1 matching pageview in the group;
  bounce (session with exactly 1 pageview) and duration (last − first event of any type) are whole-session
  properties; entry/exit are the session's first/last pageview.
- Fall-back hour: both local 01:00 hours merge into one bucket; spring-forward: that hour has no bucket.
- Previous period: same calendar days if both ends are local midnights, else the same duration.
- Funnel: greedy, each step strictly later than the previous, within one session, events in range + base filters.
- **Retention and the rotating user_id**: humble's user_id rotates daily (salted), so "the same visitor next week"
  can't be computed from it. Even sessions break at midnight in real humble data. I assume an optional
  long-lived `Stable` id (cookie or login). The generator gives one to ~35% of visitors. Cohort = first active
  local week within the range; the cell (W, k) = stable ids from cohort W active in week W+k. With humble's
  current ids the feature has no meaning; the generator keeps user_id across midnight so stitching is tested.

## Commands

```sh
cd spikes/go-columnar-v2
go test ./store                                  # unit, format/golden, power-loss, I/O errors, concurrency (CGO-free)
go test -race ./store -run TestConcurrent        # RACE_SECONDS=180 for the long run
go test ./crashtest                              # kill -9 loop; CRASH_ITERS=500 CRASH_SEED=1000; CRASH_ONLY=rebuild-
POWERLOSS_ITERS=3000 go test ./store -run 'PowerLoss|IOErrors'
go test ./store -run '^$' -fuzz FuzzPartFile -fuzztime 90s -fuzzminimizetime 10x   # also FuzzLogFrames, FuzzDecodeRecord,
                                                 # FuzzRecoverLog, FuzzPartSections, FuzzPropValue
go test ./store -run 'Golden|PartFormats|OldParts' -update   # regenerate format goldens (only on purpose)

./scripts/fetch-duckdb.sh                        # libduckdb.so v2.0.0 into .duckdb/ (gitignored)
. scripts/env-oracle.sh && (cd oracle && DIFF_SEEDS=150 go test -run 'TestDifferential|TestPreviousRange' .)

./scripts/mutation.py out.json                   # inject 30 bugs, record which mechanism catches each
./scripts/build.sh                               # bin/hstore (static), bin/crashworker, bin/duckbench
./scripts/bench.sh 1000000 results/1m /path/data 30 && ./scripts/bench.sh 10000000 results/10m /path/data 15
python3 scripts/report.py results/1m results/10m > results/report.md
bin/hstore rebuild <dir>; bin/hstore verify <dir>; bin/hstore gc <dir>
```

## Features

Own and DuckDB both implement everything below. Latency is p50 / p95 in ms for the 30-day range (7-day numbers
and the full table are in [results/report.md](results/report.md)). Every feature was compared exactly by the
differential tester (random data and states; 0 differences over 36,000 queries + 9,000 funnels + 4,500
retention, twice, 150 seeds each) **and** at benchmark size (351 result sets per size, including 300 random
queries; 0 differences at 1M and 10M). DuckDB here queries a pre-materialized table with session columns, the
most favourable layout for it.

| feature | own lines (where) | own 1M | own 10M | DuckDB 1M | DuckDB 10M |
|---|---|---|---|---|---|
| totals (pv, visitors, sessions, bounce, duration, views/session) | query.go 903 (shared engine) | 7.6 / 12.2 | 69 / 87 | 42 / 59 | 250 / 285 |
| time series hour / day / week, site TZ, DST | (engine) | 5.5 / 4.2 / 5.4 | 43 / 35 / 44 | 103 / 122 / 124 | 728 / 715 / 732 |
| top pages | (engine) | 34 / 45 | 166 / 221 | 111 / 145 | 778 / 896 |
| top referrers / countries / cities | (engine) | 7.9 / 7.8 / 10.0 | 52 / 49 / 54 | 41 / 47 / 51 | 242 / 275 / 311 |
| browsers / OS / devices | (engine) | 7.6 / 6.3 / 7.8 | 54 / 50 / 54 | 56 / 51 / 46 | 339 / 290 / 297 |
| UTM source (medium, campaign similar) | (engine) | 2.8 / 5.4 | 20 / 27 | 22 / 32 | 79 / 87 |
| entry / exit pages | mem.go 443 + stitch.go 172 | 18.5 / 18.2 | 96 / 90 | 74 / 78 | 408 / 423 |
| arbitrary AND filters (country+path, contains, entry page) | (engine) | 2.5 / 2.7 / 9.8 | 17 / 21 / 41 | 26 / 22 / 47 | 101 / 88 / 219 |
| period comparison | 34 (Compare, PreviousRange) | 11.8 / 16.4 | 111 / 165 | 74 / 94 | 407 / 447 |
| realtime last 5 min incl. unflushed tail | 34 | 0.0 / 0.0 | 0.1 / 0.3 | 12 / 21 | 22 / 34 |
| custom events by name | (engine) | 1.6 / 2.0 | 14 / 23 | 17 / 26 | 46 / 57 |
| custom event property breakdown (`prop:plan`) | ~70 (PropValue + resolver) | 14.1 / 20.9 | 108 / 118 | 18 / 28 | **57 / 66** |
| funnels (3 steps) | 197 (Funnel, compile, run) | 2.7 / 3.1 | 28 / 41 | 129 / 158 | 979 / 1068 |
| weekly retention cohorts (stable id) | 135 + stable-id column | 7.3 / 11.5 | 79 / 87 | 43 / 60 | 211 / 239 |
| retention drop / delete site (logical) | store.go | 13 / 12 ms | 9 / 14 ms | 12 / 21 ms | 25 / 133 ms |
| physical erase after delete | store.go GCLog | 2.7 s | 26.7 s | 2.6 s | 19.0 s (rematerialize + checkpoint) |
| 2000 small batches (16 clients, 100k events) | (no extra code) | ingest 0.6 s, compact 0.07-0.09 s | same | - | - |

Sum of all 30-day p50s: own 202 ms vs DuckDB 1,383 ms at 1M; own 1,329 ms vs DuckDB 8,137 ms at 10M. The one
query where DuckDB wins is the JSON property breakdown at 10M (the own store parses the raw JSON text per row).

### Ingest, flush, storage (10M pageviews + custom events = 11.2M events, 42 days, 4 sites/timezones)

| metric | own 1M | own 10M | DuckDB 1M | DuckDB 10M |
|---|---|---|---|---|
| ingest to ack, 1000 events/commit | 9.3 s (121k ev/s) | 102 s (109k ev/s) | 23.9 s (47k ev/s) | 254 s (44k ev/s) |
| total to queryable (incl. sessions) | 10.0 s | 104 s | 27.6 s | 281 s |
| peak RSS ingest | 677 MiB | 1.4 GiB | 1.4 GiB | 7.4 GiB |
| on disk | 81 MiB (log 58 + parts 23) | 656 MiB (433 + 223) | 135 MiB | 977 MiB |
| cold open / first query | 248 / 164 ms | 191 / 1024 ms | 63 / 92 ms | 58 / 644 ms |
| RSS warm after all queries | 191 MiB | 1.6 GiB | 217 MiB | 601 MiB |
| steady 1 s flush of 1000 events, p50 / p95 | 2.9 / 5.8 ms | 3.4 / 10.7 ms | 12.2 / 24.2 ms | 12.2 / 19.7 ms |
| humble-style flush incl. 600 session UPDATEs | no updates exist | no updates exist | 1222 / 1358 ms | **3712 / 3997 ms** |
| first query after a flush (newest day), p50 / p95 | 6.6 / 12.7 ms | 25 / 42 ms | needs rematerialize | needs rematerialize |
| newest-day compaction, p50 / p95 | 43 / 57 ms | 136 / 140 ms | - | - |
| rebuild everything from the log | 3.9 s (545 MiB) | 26.3 s (**4.2 GiB**) | - | sessions on the fly, one site: 1.3 s |

At 10M the humble-style DuckDB flush (append plus UPDATE of open sessions) takes 3.7 s per 1-second flush, so it
can't keep up. The own store never updates anything.

## Durability and crash results

| test | size | result |
|---|---|---|
| kill -9 loop (real fs, 27 named failpoints + random times) | 500 kills, 1,233,750 acked events checked | pass; every acked event present exactly once, every delete atomic, derived parts == fresh rebuild after each restart |
| kill -9, targeted at Rebuild | 120 iterations, 46 kills inside Rebuild | pass |
| simulated power loss (lost unsynced bytes, torn/garbage pages, per-dir op prefixes) | 3,000 seeds × 5 cuts = 15,000 power cuts | pass; also asserts no self-healing rebuild was needed |
| I/O errors injected at every op | 3,000 seeds | pass; no false ack, fail-stop on WAL fsync error |
| concurrent readers during ingest + compaction + rebuild, `-race` | 180 s | pass, no races |
| fuzz (log frames, record decode, recovery, part file, part sections, prop JSON) | 90 s each, 0.45-3.1M execs | no crashers |
| format version: log golden, part v1 + v2 goldens, v1 auto-upgrade | | pass |

Failures found and fixed: none in the store itself by these runs. The harness had gaps, found by mutation testing
(below). One store risk is open: a flipped bit in the middle of the *active* log segment is treated as a torn tail,
and acknowledged events after it are truncated away (kept only in a `.torn-*` file). See JOURNAL #13.

### Mutation matrix: can the tests fail?

30 realistic bugs injected one at a time (missing fsyncs, off-by-one watermark, lost tombstone replay, CRC check
removed, unlocked publish, unpinned snapshot, session gap boundary, stitch errors, DST/UTC buckets, Sunday
weeks, contains-as-prefix, missing visitor dedupe, funnel reset at midnight, retention in UTC, ...).

Final run: **30 of 30 caught**, baseline clean, no invalid mutants. In round 1, 5 escaped every test and 1 mutant
did not compile (counted as caught by everything, a harness bug). All were fixed by strengthening the tests, not
the store. Power loss alone catches 7 and the differential alone catches 7; kill -9 and the race detector never
catch anything the others miss. Full matrix in [JOURNAL.md](JOURNAL.md#mutation-matrix-what-each-mechanism-catches);
raw data in `results/correctness/mutation-*.json`.

| mechanism | unit | power loss | kill -9 | race | differential |
|---|---|---|---|---|---|
| caught | 15 | 14 | 8 | 5 | 20 |
| caught by it alone | 2 | 7 | 0 | 0 | 7 |

## JOURNAL summary

- Build: one session, 09:16-11:40 UTC. Store 4,813 lines; tests + oracle 3,136 lines; generator/bench 1,265.
- Iteration loop: store unit tests 0.4 s warm / 1.2 s after an edit / 13 s cold; oracle tests 2 s warm / 29 s
  cold (dynamic libduckdb, no C++ build); 10-seed differential 48 s. Details in [results/buildtimes.txt](results/buildtimes.txt).
- Bugs by mechanism: differential 2 (1 harness bug, 1 JSON-semantics divergence, documented), mutation matrix 5
  harness gaps, failpoint counters 1 harness gap, manual review 2 store bugs (1 fixed, 1 open), go vet 1,
  smoke bench 1 bench bug, crash loop / power loss / race / fuzz 0 store bugs.
- No store bug that reached a commit was caught by any automated test. Either the code was right, or the tests
  share the agent's misunderstanding. The mutation matrix shows the tests do catch every injected bug class; it
  can't show that the semantics match what humble's users expect.

## Binary sizes

`bin/hstore` 4.1 MB, static (`CGO_ENABLED=0`, `-s -w`); `bin/crashworker` 3.8 MB; `bin/duckbench` 6.2 MB +
`libduckdb.so` 96 MB (dynamic).

## Skipped or simplified

- Session-level attribution of UTM/referrer/country (they filter pageviews, not sessions).
- "Event visitors" metric (distinct users of custom events) and goal conversion rate.
- Per-day repair: `Repair` rebuilds everything, which takes 26 s at 10M.
- Streaming rebuild: rebuild holds the log in memory (4.2 GiB at 10M).
- Bit rot inside the active log segment is not distinguished from a torn tail (JOURNAL #13).
- Power loss is simulated, not tested on real hardware with cut power.
- tzdata version pinning between store and host.
- Merging parts across days or sites (not needed at this scale: one file per site-day).
- JSON numbers in properties keep their raw text (DuckDB normalizes them); duplicate keys use the last value.

## Verdict

**Viable, with one condition: a human signs off on the semantics.** The agent built a store with every requested
feature within 30 minutes of starting (on the design lessons of the v1 spike in `spikes/go-columnar/`), plus a harness that catches all 30 injected bug classes. Both engines
agree exactly on 49,500 random queries and on every benchmark result. The own store is 3-35× faster on every query but
one (JSON property breakdown at 10M), 2.5× faster to ingest, and never needs the per-flush session UPDATEs that make humble's DuckDB flush
take 3.7 s at 10M. A static 4 MB binary replaces a 96 MB native library.

- **Cost per new feature**: a breakdown or filter is config (zero code). A new metric or analysis is ~100-200 lines
  of Go + ~30-60 lines of DuckDB SQL in the oracle + generator support for the case that breaks it. Each one
  needs at least one mutation to prove a test notices (in round 1, 5 of 30 bug classes escaped every test, plus 1 invalid mutant, until the
  tests and generator were taught to produce the data and checks that expose them).
- **Remaining risks**: semantics shared between store and oracle (one author); active-segment bit rot (open);
  in-memory rebuild and a 1.6 GiB column cache at 10M; tzdata drift; power loss tested only in simulation; the
  JSON-number divergence.
- **What would make me trust it in production**: an independent spec or humble's current SQL as a third oracle,
  written by someone else; fix #13 and run the crash and power-loss suites in CI on every change, plus a nightly
  150-seed differential and mutation matrix; a real power-cut test on the target disk; run it in shadow mode next
  to the current store for a few weeks and diff the dashboards; streaming rebuild before 50M+ events per instance.
