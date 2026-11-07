# Rust port of the v3 own store (Stage A: faithful, Stage B: best Rust)

Rust port of `spikes/go-columnar-v3` (the "v3 lean" own analytics store), on the same on-disk
format, checked three ways against Go and DuckDB, and measured against Go on the same machine,
generator and seed. Journal: [JOURNAL.md](JOURNAL.md). Raw benchmark records:
`results/final/results.jsonl`; all tables (medians): [results/final/tables.md](results/final/tables.md).

**Result.** The faithful port (Stage A) gives the same answers as Go and DuckDB (0 differences in
150 seeds × 260 queries, both paths), writes the same format (MANIFEST and raw log byte-identical,
parts equal after decompression), is exactly-once under 500 kill -9s and 150 rebuild-failpoint
kills, and builds to a 3.1 MiB static musl binary. Stage A is 14-22% faster than Go on the
30-day dashboard and ingests at Go's rate (-12% to +10%), but with mimalloc its warm RSS on 4 cores
is 1.7-2.4× Go's.
Stage B (const-generic kernels, AVX2 unpack, bucket cache, per-width unpack, PGO, jemalloc; no
format change) is 28-34% faster than Go on the 30-day dashboard at 10M and on one core (12% at 1M on 4
cores), ingests 14-21% faster at 10M, and has close to Go's warm RSS at 10M on 4 cores (112/165 vs
99/161 MiB), less on one core, ~45% more at 1M on 4 cores. Its rebuild is 9% slower than Go's at
10M on 4 cores (jemalloc's cost; the same code on mimalloc is 13% faster than Go, at A's RSS).

## Layout

| path | what |
|---|---|
| `store/` | the `hstore` crate: format, WAL/log, parts, rollups, scan engine, stitching, visitor index, funnels/retention, rebuild, store; `tz.rs` and `json.rs` reproduce Go's `time` and `encoding/json` behaviour the format and queries depend on; `canon.rs` the canonical part digest |
| `store/tests/` | power-loss FS (`common/`), power-loss and I/O-error tests, log bit-flip tests, deterministic fuzz loops, `escape.rs` (Go unit tests the mutation matrix showed were missing) |
| `fuzz/` | cargo-fuzz targets (nightly): log frames, record decode, log recovery, part file, part sections, prop values |
| `cli/` | `rstore`: Go's `hstore` commands and flags (ingest, compact, rebuild, scrub, verify, gc, query, bench-*), plus `serve` (JSON lines for the Go harness) and `crashworker` |
| `harness/` | Go module: three-way differential (Go, Rust, DuckDB), crash loop with the Rust worker, canonical digests, `hharness` (benchmark specs, allocation counts, directory compare) |
| `scripts/` | `bench.py` (interleaved benchmarks), `report.py` (tables), `build-variants.sh` (Stage B variants), `pgo.sh`, `mutation.py`, `run-all-bench.sh` |

## Commands

```bash
export PATH=$HOME/.cargo/bin:$PATH
cargo build --profile dist --target x86_64-unknown-linux-musl            # Stage A static binary
cargo build --profile dist-lto --target x86_64-unknown-linux-musl -p rstore \
  --features hstore/bucket,hstore/kernel,hstore/simd,hstore/widths        # Stage B (scripts/pgo.sh adds PGO)
cargo test --release -p hstore                                            # unit, power-loss, bit-flip, fuzz loops
scripts/fetch-duckdb.sh && cd harness && . ../scripts/env-oracle.sh
DIFF_SEEDS=150 go test -tags=duckdb_use_lib -run TestDifferential3 .      # Go vs Rust vs DuckDB
CRASH_ITERS=500 go test -tags=duckdb_use_lib -run TestCrashLoopRust .     # kill -9 loop, Rust writer
hstore gen-stream -rows 10000000 | rstore ingest -stdin DIR               # Go's generator, Rust store
```

`RSTORE=path` selects the Rust binary for the harness (default `../target/release/rstore`).

## Format compatibility

Same format as v3, byte for byte where bytes can be equal:

| file | Go vs Rust | how checked |
|---|---|---|
| MANIFEST | byte-identical | after every step of the 150-seed differential (848 manifests), and at 1M/10M/high-cardinality ingest |
| raw log segments | byte-identical | every segment after every differential step (1,274) |
| sealed `.seg.zst` segments | equal after decoding (370); bytes differ | the zstd encoders differ: Go uses klauspost/compress, Rust the C libzstd (zstd crate) |
| part files (`.col`) | canonical-equal (43,742 in the differential, 171 at 1M, 171 at 10M, 171 high-cardinality); SHA-256 never equal | dictionaries and edges are always zstd: same reason. The canonical form decompresses every section and re-derives offsets, lengths and CRCs (Go: `harness/canon.go`, Rust: `store/src/canon.rs`, written independently) |
| cross-open | Go opens Rust's directory and Rust opens Go's, without rebuilding, at the end of every differential seed: same answers as DuckDB and the same scanned events; and Go opens the Rust crash worker's directory every 10th crash iteration | |

So the brief's "Rust's rebuilt parts have the SHA-256 of Go's" holds for the canonical digest,
not for raw SHA-256. Within one language rebuilds are SHA-identical (`verify`, crash loop).
Exact byte identity would need the same zstd encoder on both sides (e.g. both sides storing
dictionaries raw, a format change), or cgo libzstd in Go.

## Tests

All on Stage A (`target/release/rstore`, mimalloc) and again on the final Stage B binary
(`rsBfinal`: B features + PGO + jemalloc, the one in the table):

| check | Stage A | Stage B final |
|---|---|---|
| three-way differential, Go vs Rust vs DuckDB, 150 seeds ([log](results/correctness/diff3-150seeds.txt)) | **0 differences**: 39,000 queries × 4 paths (Go scan, Go rollup, Rust scan, Rust rollup; both languages took the rollup path on the same 7,964), 9,000 funnels, 4,500 retentions; 848 MANIFESTs byte-equal, 43,742 parts canonical-equal, 1,274 raw segments byte-equal, 370 sealed segments equal decoded; cross-open both ways every seed | **0 differences**, the same counts (39,000 × 4, rollups 7,964 = 7,964; 848 / 43,742 / 1,274 / 370 equal on disk); cross-open both ways ([log](results/correctness/B-diff3-Bf.txt)) |
| crash loop, kill -9 at random points and at 28 failpoints, exactly-once + content + rebuild digest ([log](results/correctness/crash-500.txt)) | **pass**: 500 kills, all 28 failpoints reached, 1.23M acked events checked, 50 Go cross-opens | **pass**: 500 kills, all 28 failpoints reached, 1.51M acked events checked, 50 Go cross-opens ([log](results/correctness/B-crash-Bf.txt)) |
| crash loop, rebuild failpoints only ([log](results/correctness/crash-rebuild-150.txt)) | **pass**: 150 kills, 67 inside rebuild (start, spill, before manifest) | **pass**: 150 kills, 57 inside rebuild ([log](results/correctness/B-crashrb-Bf.txt)) |
| power-loss FS (trait `Fs`, unsynced data dropped or torn at a simulated power cut), I/O-error injection, log bit flips (`store/tests/`) | **pass**: 200 power-loss seeds, 300 I/O-error seeds, every bit of 7 log files flipped | **pass** with features bucket, kernel, simd, widths ([log](results/correctness/B-ctest-B.txt)) |
| fuzzing: 6 targets (log frames, record decode, log recovery, part file, part sections, prop values), cargo-fuzz + deterministic loops ([log](results/correctness/fuzz-long.txt)) | **no crash, no hang** (19 min libFuzzer over 6 targets, plus loops in `cargo test`) | same decoders (B touches only the scan engine and unpack; `unpack_matches_scalar` checks AVX2 = scalar for every width) |
| mutation testing ([results](results/correctness/mutation.md)) | **64/64** non-equivalent of Go's 66 mutants (2 equivalent; Go v3: 64/64): first caught by diff 39, unit 15, powerloss 9, **compiler 1** (`no-lock-ondurable`: publishing the tail without the write lock does not type-check). Round 1 was 57/64: 7 survivors that Go catches with unit tests the port had not ported (part CRC, DST hour buckets, short spill file, log-GC trailer, sparse decode ×3); ported to `store/tests/escape.rs` and `enc.rs`, all caught in round 2 | **12/12** Stage B mutants (bucket cache, kernel flags, AVX2/per-width unpack, mmap): diff 6, unit 6; round 1 11/12 (`b-mmap-crc`, caught after the corrupt-part port) |
| result equality in the benchmarks: 49 specs + 300 random queries at 1M and 10M, 1 and 4 cores | 349/349 JSON-equal to Go | 349/349 JSON-equal to Go (every B variant) |
| `verify` (rebuild equals the stored parts) at 1M/10M; Go vs Rust directory compare at 1M, 10M, high cardinality | ok; MANIFEST equal, 171/171 parts canonical-equal each | ok |
| static binary | `file`: statically linked; `ldd`: not a dynamic executable | same |

## Stage B: what was tried and what it gives

Each optimization is a cargo feature of `hstore` (or a build profile), so A + one optimization can
be built and measured alone (`scripts/build-variants.sh`). The profile of A's dashboard
(pprof-rs, 1M) pointed at: the generic row loop of `scan_view` (30% inclusive), block decoding
(24%: bit-unpacking, CRC, copies), the per-row time-bucket division, and the merge of partials.

Measured alone on top of A, **one pinned core, dashboard only, 5 interleaved reps, A re-measured
in the same window** (on 4 cores the rep-to-rep noise was ±5-8%, larger than most single effects):

| optimization | feature | 1M 30-day sum | 10M 30-day sum | queries it moves | Rust-only or portable to Go | estimated gain for Go |
|---|---|---|---|---|---|---|
| time-bucket cache: reuse the previous row's bucket, no 64-bit division per row | `bucket` | -3.7% | -3.4% | series_day -15..-18%, series_hour -5% | **portable** (plain algorithm) | the same ~3% of the dashboard |
| const-generic row kernel: 64 monomorphized loops, flags (selection, grouping mode, visitors, sessions, time check) are constants | `kernel` | -3.6% | -5.0% | series -6..-10%, totals -3..-5% | **Rust-only** (Go generics are shape-stenciled, no const parameters; Go could hand-duplicate a few hot loops) | 2-4% with hand-duplicated loops |
| AVX2 bit-unpacking with run-time dispatch (Go v3's `GOEXPERIMENT=simd` algorithm, in the default build) | `simd` | -5.3% | -2.7% | filters -6..-11%, funnel -5..-8% | **portable** (Go v3 has it behind GOEXPERIMENT=simd; or Go assembly) | ~3%, already written |
| scalar unpack monomorphized per bit width (no-AVX2 fallback and widths > 25) | `widths` | -3.6% | -2.5% | top pages, filters | **portable with code generation** (go:generate 32 functions) | 1-3% |
| zero-copy mmap of part files (raw sections returned as slices of the mapping) | `mmap` | -0.8% | -2.7% | totals, retention, filters | **portable** (syscall.Mmap) | 1-3%, at the same RSS cost |
| fat LTO + 1 codegen unit + panic=abort | profile `dist-lto` | -1.6% | +2.8% | none (noise) | Rust-only (Go has no LTO; it inlines across packages anyway) | 0 |
| all of the above except mmap and LTO's effect | B without mmap | -13.0% | -12.7% | series -18..-32% | | |
| + PGO (trained on the 1M dashboard, random queries, ingest, rebuild) | `scripts/pgo.sh` | -16.8% | -16.8% | everything -2..-34% | **portable** (Go 1.21+ PGO, `default.pgo`) | 2-7% (Go's published range) |
| allocator: jemalloc instead of mimalloc (final B) | `jemalloc` | see allocator table | | RSS -40%, queries +8% | Rust-only (Go: GOGC/GOMEMLIMIT instead) | |

The parts add up: each is 3-5%, together 13%, with PGO 17% on one core. mmap was left out of
the final B: it saves little time and adds the touched part pages to RSS as file-backed memory
(+33 MiB at 1M, +120-250 MiB at 10M). LTO alone gives nothing measurable, but the PGO build
uses it. Not done: bumpalo arenas (allocations are already ~150k per 49 queries at 10M, mostly
long-lived per-query vectors from thread-local pools), hashbrown with a fast hasher (hashing
was ~2% of samples), a new format version (the engine, not the format, was the bottleneck; the
gains above need no format change, which keeps A and B on one byte-compatible format and the
cross-language checks unchanged).

Allocators (Rust A, 4 cores; A uses mimalloc, the final B jemalloc):

| allocator | 1M ingest ev/s | 1M ingest peak MiB | 10M ingest ev/s | 10M ingest peak MiB | 1M 30d ms | 1M RSS dash | 10M 30d ms | 10M RSS dash | 10M RSS +300 |
|---|---|---|---|---|---|---|---|---|---|
| mimalloc (A default) | 142,456 | 308 | 158,938 | 380 | 73.0 | 84.7 | 442 | 177 | 266 |
| mimalloc, purge_delay=0, no eager commit | 149,285 | 177 | 169,897 | 228 | 81.1 | 57.4 | 511 | 135 | 206 |
| jemalloc | 151,638 | 298 | 182,958 | 340 | 89.5 | 53.2 | 477 | 108 | 161 |
| musl malloc | 124,891 | 129 | 141,351 | 178 | 117 | 18.2 | 550 | 53.9 | 118 |
| glibc malloc (dynamic, reference) | 141,168 | 238 | 164,669 | 565 | 63.1 | 27.1 | 438 | 88.0 | 141 |

musl's own malloc gives the smallest RSS (below Go) and the slowest queries (equal to Go);
mimalloc the fastest queries and the largest RSS (per-thread heaps keep freed pages; even with
`MIMALLOC_PURGE_DELAY=0` it stays above jemalloc); jemalloc sits in between: Go's RSS, 8-16%
faster queries than Go, the best ingest. The live heap is the same everywhere (Rust 54 MiB vs
Go's 49 MiB live after GC at 10M): the RSS differences are allocator retention, not data.

zstd: the C libzstd through the `zstd` crate (static, in the musl binary). The pure-Rust
`ruzstd` decoder (feature `ruzstd`) is 1.8-3x slower on the same sections:

| decoder | size | parts | file MiB | raw MiB | ms | raw MiB/s |
|---|---|---|---|---|---|---|
| libzstd (C, zstd crate) | 1m | 171 | 31.2 | 37.2 | 20.3 | 1,830 |
| ruzstd (pure Rust) | 1m | 171 | 31.2 | 37.2 | 60.3 | 617 |
| libzstd (C, zstd crate) | 10m | 171 | 272 | 290 | 114 | 2,544 |
| ruzstd (pure Rust) | 10m | 171 | 272 | 290 | 203 | 1,427 |

With v3's default codec only dictionaries and edges are compressed, so this matters little for
queries; it would matter for `packedzstd` and for log segment reads.

## Go v3 vs Rust A vs Rust B

Medians of 3 interleaved reps (Go, A, B alternate per rep); 4 cores unless "1 core"; same
generator stream and seed; fsync on. "B final" = B features + PGO + jemalloc; "B mimalloc" = the
same code and PGO with mimalloc (`rsBnommappgo`), shown because the allocator decides the
speed/RSS trade-off. B final was measured in a later window together with Go and A; full tables
including p50/p95 of all 49 queries, 1M and 1-core variants: [results/final/tables.md](results/final/tables.md).

| metric | Go v3 | Rust A | Rust B final | Rust B mimalloc |
|---|---|---|---|---|
| ingest 10M, events/s (acked, fsync) | 154,916 | 158,938 | **187,296** | 192,826 |
| ingest 10M 1 core, events/s | 128,481 | 139,059 | **145,958** | 144,669 |
| ingest 1M, events/s | 161,931 | 142,456 | 157,025 | 171,904 |
| ingest peak RSS 10M, MiB | 355 | 380 | **341** | 389 |
| rebuild 10M, s | 19.4 | 16.9 | 21.2 | 16.8 |
| rebuild 10M 1 core, s | 33.2 | 29.4 | 32.4 | 27.7 |
| rebuild peak RSS 10M, MiB | 389 | 464 | **317** | 476 |
| 30-day dashboard, sum of p50, 1M | 85.3 ms | 73.0 | 75.3 | 64.3 |
| 30-day dashboard, 1M 1 core | 184 ms | 150 | 133 | 128 |
| 30-day dashboard, 10M | 568 ms | 442 | **407** | 374 |
| 30-day dashboard, 10M 1 core | 1,653 ms | 1,315 | **1,098** | 1,070 |
| all 49 queries, sum of p50, 10M | 759 ms | 616 | **560** | 512 |
| cold first pass of the 49 queries, 10M | 1,006 ms | 789 | 690 | |
| warm RSS after dashboard, 1M | 35.0 MiB | 84.7 | 51.3 | 80.8 |
| warm RSS after +300 random queries, 1M | 57.4 MiB | 125 | 82.4 | 111 |
| warm RSS after dashboard, 10M | 98.6 MiB | 177 | 112 | 184 |
| warm RSS after +300 random queries, 10M | 161 MiB | 266 | **165** | 273 |
| warm RSS after +300 random, 10M 1 core | 127 MiB | 152 | **106** | 155 |
| live heap after the dashboard, 10M | 48.9 MiB (after GC) | 53.9 | 54.4 | |
| allocations, dashboard cold pass, 10M | 345,132 | 154,270 | 154,161 | |
| open, cold page cache, 10M | 241 ms | 192 | 224 | 212 |
| open, warm, 10M | 143 ms | 75.6 | 62.0 | 58.9 |
| disk 10M: log / parts | 433 / 272 MiB | 433 / 272 | 433 / 272 | |
| high cardinality (1M paths): ingest peak / top10_pv_all / nolimit_all | 580 MiB / 2.16 s / 5.88 s | 466 / 1.65 / 5.90 | 435 / 1.94 / 5.96 | |
| binary (static, stripped) | 7.4 MiB (5.1 stripped; CGO off) | 3.1 MiB | 3.1 MiB | |
| LOC, store (non-blank, non-comment) | 7,902 | 7,741 | 8,177 (+436 B) | |
| LOC, CLI / tests | 493 / 2,741 | 857 / 1,262 + 1,333 harness | | |
| cold build (release) | 10.2 s | 38.3 s (dev 36.7 s; LTO 51.3 s) | | |
| incremental build after a one-line edit in the scan engine | 1.3 s | 12.4 s release, 1.0 s dev, 5.7 s `cargo check` | | |
| store test suite (build + run, then again) | 30.9 s, 25.4 s | 59.7 s, 39.6 s | | |

Per query (10M, 4 cores, p50) B is faster than Go on 46 of 49 queries; three UTM breakdowns are
1-3% slower (within the noise). The largest gains are
property queries (0.36-0.41× Go), country/path and contains filters (0.56-0.64×), totals and the
top-device/browser breakdowns (0.64×), and day/week series (0.65-0.75×); see the per-query tables.

## Verdict

Rust was worth the port for speed on this engine: the faithful port is 14-22% faster than Go on
queries at the same format, and Rust-only techniques plus PGO bring it to 28-34% faster at 10M with
close to Go's memory footprint and 14-21% faster ingest at 10M, all checked by the same differential, crash, fuzz
and mutation machinery. The costs are a 2-10× slower build loop (cold build 3.7×, incremental release build 10×; a dev build is as fast as `go build`, 1.0 vs 1.3 s; tests 2×), Go's `time`/`json`/`rand`
reproduced by hand for byte compatibility, and an allocator choice that has to be made
deliberately (mimalloc: fastest and 1.7× Go's RSS; jemalloc: Go's RSS, 9% slower queries and a
25% slower rebuild). About half of B's gain (bucket cache, AVX2/per-width unpack, PGO) is
portable to Go and by my estimate worth ~10% there, so the gap to an optimized Go would be ~15-25%, not 30%.
