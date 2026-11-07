# Spike v3: a memory-lean own store

Question: v2 was fast but held 1.5 GiB at 10M events, and 4 GiB during rebuild. How lean can it get, with good
performance and with the same correctness bar? v2 stays untouched in `../go-columnar-v2`, as the baseline.

## Result at 10M events (11.2M with custom events)

v2 was measured again on this machine, with the same log. Query times are medians of three interleaved runs of both
binaries (`results/final/interleaved-10m.json`), because the machine drifts by up to 20% between runs.

| target | v2 | v3 | met? |
|---|---|---|---|
| warm RSS after dashboard ≤ 200 MiB | 1561 | 92-101 dashboard alone; 163-176 with 300 random queries too | yes |
| stretch: ≤ 100 MiB | - | dashboard alone 92-101, borderline; with random queries 66 under `GOMEMLIMIT=64MiB`, 30d sum 12% slower | borderline; met with tuning |
| rebuild peak ≤ 500 MiB | 4098 | 395 (and faster: 19 s vs 28 s) | yes |
| ingest peak ≤ 500 MiB | 1225, generator in process | 382, generator in another process | store yes; **976 with the generator in process** |
| every query's p50 within 2x | - | 46 of 49; 37 faster than v2 | **no: 3 misses** |

The three misses: `realtime` 26x (2.3 ms vs 0.09 ms: v2 has the day's columns in RAM), `filter_country_path` 2.4x at
30d and 2.1x at 7d (37 ms vs 15 ms). Next closest: `series_hour/7d` 1.7x, `series_day/30d` 1.7x.

Sum of the 30-day p50s: 585 ms vs 1223 ms. Cold dashboard: 1.0 s vs 2.8 s. Disk: parts 272 MiB vs 223 (+22%), log the same.
All 349 results compared are identical to v2's at both 1M and 10M.

Not met in the high-cardinality case (below): with 1M distinct paths, top-10 queries peak at 555-651 MiB, and
store-only ingest at 646 MiB.

## Where the time and memory went in v2

Pprof at 10M, `results/profiles/`. Analytics here bottlenecks on materialized memory and distinct counting, not on decompression:

- Dashboard CPU: row loop 37% flat (`scanView` 54%), distinct visitors (`unionUUIDs`) 34%, JSON props 8%, GC 2%, zstd about 0 when warm.
- Allocations: 88 GiB in 15 dashboard runs, 69 of them in `unionUUIDs`, 14 in visitor lists.
- Live at peak: decoded code columns 248 MiB, union buffers 102, timestamps 87, fragment tables 45.
- Ingest: half the CPU and a third of live memory are the generator. Rebuild: the whole log in `memDay`, 1426 of 1728 MiB live.
- Page cache: v3's file-backed RSS is 4.6 MiB. Compressed bytes live in the page cache and are read with `pread`; no mmap.

## Step by step

At 10M; `results/steps/table.md` has p50/p95 per query per step at 1M and 10M. One run per step, so differences under 20% are noise.

| step | warm RSS | peak | Go heap | parts | rebuild peak | sum 30d p50 |
|---|---|---|---|---|---|---|
| v2 | 1561 | 1561 | 865 | 223 | 4098 | 1417 |
| 1: streaming blocks, dense visitor numbers | 168 | 209 | 79 | 177 | 4799 | 1693 |
| 2: bit-packed | 150 | 188 | 117 | 209 | 3974 | 1179 |
| 2b: bit-packed + zstd | 147 | 191 | 120 | 172 | 4262 | 1368 |
| 3, 4: rollups, day-at-a-time rebuild | 150 | 180 | 103 | 272 | 390 | 672 |
| final | 163 | 197 | 117 | 272 | 395 | 748 |
| final, interleaved medians | 169 | 174 | 111 | 272 | - | 585 |

At 1M: warm 202 to 57 MiB, rebuild 445 to 273 MiB, parts 23 to 31 MiB, sum 178 to 112 ms.

### What paid off

- **Dropping decoded-column caching, plus dense visitor numbers and bitsets**: nearly all of the warm memory gain, 1561 to 168 MiB.
  Distinct counts go from allocating 69 GiB to a bitset per group, and only for groups that can reach the top K.
- **Bit-packing instead of zstd**: gave back the time streaming lost. zstd on top saves 18% disk for about 16% more query time; off by default.
- **Day-at-a-time rebuild**: 4098 to 395 MiB, and faster.
- **Rollups**: 2-7x on the top-N queries, at +30% parts. 7-day queries gain less, since 2 of the 8 UTC days are partial and scan.
- **Filters first, over codes**: `filter_contains` 2.3x to 1.3x. Other columns are read at the selected rows only.
- **`GOMEMLIMIT`**: cheap, and separate from all of the above. `128MiB`: warm 128, no measurable query cost, rebuild 201 MiB in 27 s instead of 378 in 17 s.

| setting | warm | peak | sum 30d p50 | rebuild peak | rebuild |
|---|---|---|---|---|---|
| default | 159 | 161 | 595 | 378 | 17.5 s |
| `GOGC=50` | 118 | 130 | 613 | 301 | 18.2 s |
| `GOGC=25` | 91 | 99 | 768 | 261 | 22.7 s |
| `GOMEMLIMIT=64MiB` | 66 | 78 | 666 | 207 | 46.4 s |
| `GOMEMLIMIT=128MiB` | 128 | 133 | 591 | 201 | 27.4 s |
| `GOMEMLIMIT=256MiB` | 165 | 165 | 566 | 275 | 17.3 s |

### What did not

- **Rollups for time series**: `series_hour` and `series_day` still scan unless the zone aligns with UTC. Counting sessions across slots needs a list of fragments per slot, about the size of the data. They stay at 1.6-1.7x.
- **Spilling group-by state**: not built. At normal cardinality there is nothing to spill. See below.
- **HLL**: not built. The exact path is fast enough, so there was nothing to trade.
- **`realtime`**: nothing cheap fixes it on compacted data, since a 5-minute window over user-sorted rows must decode the day's timestamps. In production the last minutes are in the tail, which this benchmark does not exercise.

### SIMD verdict: not worth it

Only one kernel showed up in the profile: unpack, at about 11% of dashboard CPU before rollups.

| kernel, 64k values | before | pure Go | AVX2 (`GOEXPERIMENT=simd`) |
|---|---|---|---|
| unpack w≤8 | 1.5 ns/value | 1.05 | 0.55-0.75 |
| unpack w=16 | 1.5 | 2.0: slower than before at w≥16, where only one value fits a load | 0.55 |
| filter selection, 50% match | 5.3 ns/value branchy | 0.77 branchless | - |
| filter selection, 1% match | 0.65 branchy | 0.66 branchless | - |

End to end, sum of 30d p50: pure Go 565 and 594 ms, AVX2 591 and 568 ms, so no gain above noise. The branchless Go loop is
the real gain, and it needs no assembly. The AVX2 experiment stays in `store/enc_simd_amd64.go`, used only in a
`GOEXPERIMENT=simd` build and only with AVX2, with the pure Go loop as fallback. There is no CPU floor. I would delete it.

### High cardinality: 1M distinct paths over the range

`scripts/highcard.sh`; v2 and v3 give identical results on all 5 queries. `results/steps/highcard.txt`.

| | v2 | v3 | v3, `GOMEMLIMIT=256MiB` |
|---|---|---|---|
| parts | 298 MiB | 530 MiB | |
| rebuild | 5390 MiB, 37 s | 551 MiB, 21 s | 311 MiB, 28 s |
| ingest, generator in process | 1489 MiB | 1179 MiB | |
| ingest, store only | - | 646 MiB | |
| top 10 by pageviews, 30d | 1826 MiB, 7.1 s | 651 MiB, 1.7 s | 555 MiB, 2.3 s |
| top 10 by visitors, whole range | 2232 MiB, 9.5 s | 812 MiB, 3.2 s | |
| no limit, whole range (999k rows) | 2302 MiB, 15.8 s | 1095 MiB, 10.5 s | 842 MiB, 9.0 s |

These run cold, in a new process. 3x better than v2, and over budget. The profile shows per-day group state at about
244 MiB live (per-day flat arrays and scan buffers), not a leak. I did not add spilling: for a dashboard the next
step is more compact per-day state, and only then a spill. If 1M-path sites matter, that is the open work, and it
would be a rollup size question too (+78% disk over v2).

## DuckDB alongside

Same generator and seed, same 349 answers; `results/final/duck-memory-limit.json`. This machine, 5 warm runs.

| engine | warm RSS | peak | sum 30d p50 | disk | ingest |
|---|---|---|---|---|---|
| v3 | 169 | 174 | 585 ms | 272 + 434 MiB log | 382 MiB store only, 125 s |
| v2 | 1561 | 1561 | 1223 ms | 223 + 433 | 1225 MiB, 115 s |
| DuckDB default | 610 | 1401 | 7863 ms | 977 MiB | 7548 MiB, 253 s |
| DuckDB `memory_limit=500MB` | 511 | 651 | 10122 ms | | |
| DuckDB `memory_limit=200MB` | 336 | 352 | 14668 ms | | |

All DuckDB limits returned the same results, with no errors. DuckDB computes sessions in SQL over a general engine; v3
has only this job, and a mutation-tested but young implementation of it. See v2's README for that wider comparison.

## Other costs, at 10M

| | v2 (other machine) | v3 |
|---|---|---|
| append batch p50 / p95 | 3.4 / 10.7 ms | 3.4 / 11.3 ms |
| newest day compact p50 | 136 ms | 167 ms |
| query after flush p50 | 25 ms | 36 ms |
| Open, then first query, cold page cache | 191 + 1024 ms | 227 + 440 ms |
| log GC | 26.7 s | 29.6 s |

## Log recovery fixes

All three problems found in the v2 review are fixed, with tests in `store/logflip_test.go`:

1. A bit flip mid active segment, in uncompacted events: Open used to cut acknowledged events into `.torn-*`. Now each batch starts with a mark frame recording the fsynced LSN, and Close writes a last one. A later valid mark proves the damage is in acknowledged data, and Open refuses.
2. A flip in events already in parts: Open refused, after truncating. It now decides first; refusal leaves the log byte-identical.
3. A flip in a sealed `.zst` segment went unnoticed until a rebuild. Segments now end in a checksum trailer, and `ScrubLog` / `Options.ScrubOnOpen` / `LogHealth` / `hstore scrub` check them in 137-218 ms and 13 MiB for 434 MiB of log. Segments from before the trailer are checked by decompressing them: 14 s and 246 MiB.

**Remaining gap**: a flip in the final batch before a crash, with no later mark, looks like a torn write. It is cut into `.torn-*`, and `Stats.TornValidFrames` flags it. An active segment written by v2 has no marks until its first new batch.

Format: part version 3. A v2 data dir upgrades on Open (`NoUpgrade` reads it as it is); checked on a real 1M v2 dir, 49 of 49 results equal. v3 logs have mark frames v2 cannot read: there is no way back.

## Correctness

All on the final code. Logs in `results/correctness/`.

| suite | result |
|---|---|
| store unit, format, bit-flip and escape tests | pass |
| DuckDB differential, 150 seeds | 36,000 queries (7,964 answered from rollups), 9,000 funnels, 4,500 retention: 0 differences. Each query runs through rollups and through the scan, both against DuckDB. Seeds also vary block size, codec and rebuild buffer. 623 s |
| kill -9 loop | 500 kills, 1,579,169 acknowledged events all found; plus 120 kills on rebuild and spill failpoints (610,536) |
| power loss, simulated FS | 3000 seeds × 5 cuts, rebuild with tiny buffers, no spill files left behind |
| race | 180 s of readers during ingest, compaction and rebuild |
| fuzz | 7 fuzzers × 90 s, 0 failures (log frames, records, recovery, part file, part sections v2/v3, props) |
| mutation matrix | 64 of 64 caught; 2 equivalent mutants. See below |
| v2 data dir | upgraded on Open, 49 of 49 results equal; v1/v2 goldens still read |

The long kill -9, power-loss, race and fuzz runs ran before a one-line fix to the prop-group remap (the differential found that bug,
see JOURNAL). That fix touches only the scan, and the differential and unit tests ran again after it.

**Mutation matrix**: 66 injected bugs, 30 from v2 and 36 for the new code (rollups, encodings, sparse decode,
spill files, log marks, trailers). Round 1: 56 caught, 6 escaped, 4 did not compile. Of the 6, 4 were test gaps
(short spill file, sparse decode validation, GC dropping the trailer, hourly buckets on a DST day), now covered in
`store/escape_test.go`. 2 are equivalent: a guard the caller duplicates, and a value always equal to the original.
Final run: every non-equivalent mutant caught, baseline clean.

| mechanism | unit | power loss | kill -9 | race | differential |
|---|---|---|---|---|---|
| caught | 40 | 21 | 13 | 8 | 43 |
| caught by it alone | 11 | 8 | 0 | 0 | 15 |

The one bug the tests found in new code: a prop group with a selective filter read rows that sparse decode had
not filled, an index out of range. Only the 150-seed differential found it; the 10-seed runs missed it.

## Cost in code

| | v2 | v3 |
|---|---|---|
| store code | 4,813 lines | 8,759 (+82%), including v1/v2 part readers kept for the upgrade |
| store tests | 1,696 | 2,648 |
| oracle + crash tests | 1,198 | 1,238 |
| `bin/hstore`, static, `-s -w` | 4.7 MB | 5.3 MB |

Where the new lines went: rollups 611, streaming block format 1,245, encodings 451, filter-first scan about 900,
day router and spill 412, log marks, trailers and scrub 200 more in `log.go`.

The complexity is in two places. Rollups need a second code path for every query shape that must give exactly
the scan's answer, including sessions that cross midnight. The differential runs both paths for that reason.
Sparse decode leaves stale values in rows nobody selected, which caused the one bug found. Each new
code path relies on the differential and on mutants that hit it.

## Commands

```bash
./scripts/build.sh && ./scripts/fetch-duckdb.sh
go test ./store                                   # unit, format, power loss, bit flips (CGO-free)
CRASH_ITERS=500 go test ./crashtest               # kill -9 loop
. scripts/env-oracle.sh; (cd oracle && DIFF_SEEDS=150 go test -run TestDifferential .)
scripts/longruns.sh                               # everything long, into results/correctness/
scripts/mutation.py OUT.json                      # mutation matrix; --check validates the patterns
scripts/stepbench.py NAME [1m,10m] [-- ENV=V ...] # one step's numbers; needs /tmp/runs/base and data
bin/hstore gen-stream -rows 10000000 | bin/hstore ingest -stdin DIR   # ingest without the generator's memory
bin/hstore scrub DIR
```

Environment knobs for comparisons: `HSTORE_CODEC=fixed|packed|packedzstd`, `HSTORE_BLOCK`, `HSTORE_REBUILD_BUF_MB`, `HSTORE_REBUILD_INFLIGHT_MB`, `HSTORE_HIGHCARD_PATHS`, `DUCKDB_MEMORY_LIMIT`.

## Verdict

Lean: at 10M events v3 holds 92-101 MiB after the dashboard and 163-176 MiB after 300 more random queries, against
1.5 GiB for v2 (with `GOMEMLIMIT=128MiB`, 128 MiB at no measurable query cost). Rebuild peaks at 395 MiB instead of 4.1 GiB,
and most queries got faster: the 30-day dashboard sums to 0.6 s against 1.2 s. The memory went into caching decoded columns
and allocating per visitor, not into compression, so streaming with bitsets and rollups fixed memory and speed together.

The cost: about 4,000 more lines of store code, 22% more disk for parts, and two code paths that must agree.
Misses: `realtime` 26x slower in this benchmark, `filter_country_path` 2.1-2.4x, ingest with the generator in
process at 976 MiB, and 1M-path sites at 555-1095 MiB per query. SIMD bought nothing end to end.

I would take v3's format and rebuild to the next stage, set `GOMEMLIMIT`, and leave the SIMD out. Before
production: serve `realtime` from the tail, and decide whether high-cardinality sites matter enough for compact
per-day group state.
