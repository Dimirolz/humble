# Kernel tournament: Zig

These are read-only K1-K4 kernels written in Zig 0.17.1 over Go v3 part files (`spikes/go-columnar-v3`). They follow Go v3
semantics with rollups disabled. The Zig engine (`kz`) speaks the same JSON-lines protocol as `rstore serve`, so one
harness drives Zig, Go v3 (`goref`, a thin driver over the v3 store) and Rust B (`rsBfinal serve`).

| kernel | query |
|---|---|
| K1 | pageviews by path, top 10, ties ascending by key |
| K2 | exact distinct visitors |
| K3 | country = X AND path = Y: pageviews and exact visitors |
| K4 | hourly pageview series in local time, DST-correct, 30 days |

**Result:** 0 differences against Go v3 on 1,400 queries (300 per kernel at 1M, 50 per kernel at 10M), at 1 and 4
threads. Zig is the fastest of the three on every kernel: 2.3-4.9x faster than Go v3 and 1.1-3.6x faster than Rust B at p50
on 4 threads (2.5-5.1x and 1.3-3.0x on 1 thread), at about a third of their peak RSS. Part of that lead comes from specialization, not the language (see
[Caveat](#caveat-what-the-speed-difference-is-made-of)).

## Layout

| file | lines (code) | what |
|---|---|---|
| `build.zig` | 48 | static x86_64-linux-musl exe; the `simd_v3.zig` object built for x86-64-v3 and linked in; `-Dcpu`, `-Dv3`, `-Dsafety` variants; `zig build test` |
| `src/enc.zig` | 270 | varints, const/fixed/bits/RLE decoders, comptime per-width unpack (`inline 1...32`), u64 unpack (`inline 1...56`), tests |
| `src/simd.zig` | 41 | `@Vector` unpack for w 1..24: byte shuffle and per-lane shift tables computed at comptime |
| `src/simd_v3.zig` | 8 | exports the vector unpack and std CRC-32C compiled for x86-64-v3 |
| `src/dispatch.zig` | 66 | `cpuid`/`xgetbv` detection (SSE4.2, AVX2, BMI2, OS YMM state) and the function choice |
| `src/tz.zig` | 264 | Go `time.Location` lookup, plus a port of Go's POSIX TZ rule evaluator (`tzset`); std.tz only parses TZif |
| `src/store.zig` | 354 | MANIFEST (JSON + CRC32C), part header and section table validation, section read (pread, CRC, zstd), dicts, dense visitor index (k-way merge) |
| `src/kernels.zig` | 460 | planning, the thread pool (`Io.Group.async`), per-worker slab (FixedBufferAllocator) and arena, K1-K4 scan loops, merge |
| `src/main.zig` | 249 | JSON-lines `serve` (arena per request), `check`, `unpackbench`, `crcbench`, `cpu` |
| `src/counting.zig` | 29 | counting allocator wrapper (`KZ_COUNTALLOC=1`) |
| **Zig total** | **1,741** (1,965 with comments and blank lines) | |
| `goref/main.go` | 86 | Go v3 reference driver: open/query/close, `sample_ts` |
| `scripts/kz.py` | 251 | query generator, differential runner, interleaved bench, report |
| `scripts/mutants.py` | 42 | mutation check of the differential runner |

For scale, the whole Go v3 store is 8,759 lines without tests. Its read path alone (`part3.go`, `enc.go`, `scan.go`,
`index.go`, `query.go`) is about 3,260 lines, but it is a general engine: rollups, every filter and every group-by.
Rust B is 8,986 lines.

## Commands

```sh
# toolchain: https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz
zig build -Drelease            # zig-out/bin/kz, static musl, ReleaseFast, x86-64 baseline + v3 object
zig build test                 # unit tests (all widths x unpack modes, varints, tz rules)
zig build -Drelease -Dsafety   # ReleaseSafe variant; -Dv3=false, -Dcpu=x86_64_v3 for the others
kz check DIR                   # open and validate every part, decode every section
kz cpu                         # what the dispatcher picked
kz unpackbench | kz crcbench   # micro benchmarks
kz serve                       # JSON lines on stdin: {"op":"open","dir":..}, {"op":"query","q":{..}}; HSTORE_THREADS=n

# Go reference and datasets (seed 20250301 = gen.Seed, a constant in the v3 generator)
(cd goref && go build -o /tmp/runs/bin/goref .)
hstore gen-stream -rows 10000000 | hstore ingest -stdin DATA/10m      # same for 1m

# queries, differential, benchmarks
python3 scripts/kz.py gen  --n 300 --seed 1 --paths results/paths.json --ts results/ts-1m.json --out results/q1m-300.jsonl
python3 scripts/kz.py diff --data DATA/1m --queries results/q1m-300.jsonl --threads 4 \
    --ref goref=goref --eng kz=kz --eng "rustB=rsBfinal serve"
scripts/final-diff.sh          # the final differential below
scripts/bench-all.sh           # main bench (5 reps x 30 runs) and the variant bench
scripts/buildtimes.sh          # cold/incremental build times
python3 scripts/mutants.py     # 12 injected bugs, one per build
```

Environment notes:

- The container has 4 CPUs (0, 8, 14, 15) and 8 GB RAM; the CPU is AMD EPYC Rome with AVX2.
- Long jobs ran under `systemd-run`.
- Thread counts are pinned with `taskset`, plus `HSTORE_THREADS` (Zig and Rust) or `GOMAXPROCS` (Go).

## Zig vs Go v3 vs Rust B (10M rows, 171 parts)

Benchmark method:

- Each engine runs in a fresh process for every (rep, threads, engine) combination. The engine order rotates between
  reps.
- Each run makes one first pass, then 30 timed runs per query; 5 reps are pooled.
- Times are wall clock through the pipe, so they include JSON. The pipe overhead is 0.08-0.28 ms.
- Rollups are off for every engine.
- Queries use site-a in America/New_York, on ranges ending 2025-04-12 local. K3 uses DE and /section-3.
- Raw data: `results/bench-10m.json`.

p50 / p95 ms on **1 thread**:

| kernel | Zig | Go v3 | Rust B |
|---|---|---|---|
| K1 7d | **5.55** / 11.26 | 21.08 / 31.48 | 11.55 / 21.04 |
| K2 7d | **7.89** / 16.17 | 22.16 / 32.19 | 14.26 / 23.90 |
| K3 7d | **7.19** / 15.25 | 18.45 / 28.24 | 9.48 / 19.43 |
| K1 30d | **19.48** / 29.88 | 98.90 / 104.07 | 57.87 / 60.19 |
| K2 30d | **30.87** / 40.91 | 99.88 / 102.92 | 66.50 / 68.71 |
| K3 30d | **29.92** / 40.33 | 85.09 / 87.90 | 38.28 / 49.06 |
| K4 30d | **67.07** / 69.46 | 165.35 / 172.06 | 103.05 / 106.62 |
| peak RSS MiB | **13.0** | 69.3 | 33.1 |

p50 / p95 ms on **4 threads**:

| kernel | Zig | Go v3 | Rust B |
|---|---|---|---|
| K1 7d | **2.72** / 3.31 | 7.47 / 10.45 | 4.95 / 7.59 |
| K2 7d | **2.48** / 3.70 | 7.21 / 9.82 | 4.88 / 7.54 |
| K3 7d | **2.49** / 3.15 | 5.73 / 6.54 | 3.12 / 5.56 |
| K1 30d | **6.15** / 7.85 | 29.84 / 37.01 | 22.22 / 26.50 |
| K2 30d | **8.50** / 13.50 | 26.94 / 35.87 | 17.24 / 23.01 |
| K3 30d | **9.10** / 12.59 | 20.99 / 27.20 | 10.41 / 13.47 |
| K4 30d | **16.76** / 19.57 | 42.65 / 52.52 | 27.87 / 30.87 |
| peak RSS MiB | **24.9** | 76.0 | 68.7 |

Peak RSS is VmHWM per process, the median of reps. One process runs all queries, including building the visitor index.

### Binary, build and toolchain

| | Zig | Go v3 | Rust B |
|---|---|---|---|
| binary | 617 KiB (`kz`) | 4.5 MiB (`goref`), 5.1 MiB (`hstore`) | 3.1 MiB |
| static? | `file`: statically linked, stripped; `ldd`: not a dynamic executable; **runs in an empty chroot** holding only the binary, the data and one zone file ([`results/static.txt`](results/static.txt)) | statically linked | statically linked (musl) |
| cold build | 153 s with an empty global cache (build runner, compiler-rt, musl libc); **22 s** with a warm global cache | 8.1 s (`go clean -cache`) | 60 s (dist-lto, no PGO) |
| one-line edit | 20 s release, **1.4 s** debug | 1.0 s | 30 s (dist-lto) |
| unit tests | 1.2 s (`zig build test`, debug) | | |
| toolchain | 55 MB download, 407 MB unpacked, 5.3 s download and unpack; nothing else needed for static musl | 276 MB | 1.0 GB rustup + 64 MB cargo, plus apt `musl-tools` and `make` |

Zig's release build is one LLVM unit, so an edit rebuilds everything (20 s). The debug build is fast (1.4 s) and has
all the safety checks; I used it for the development loop and the first differential runs. Build times are in
`results/buildtimes.txt`.

## Zig features, measured separately

End to end at 10M on 1 thread, p50 ms (`results/variants-10m.json`, 3 reps × 20 runs). Each variant changes one thing
from `kz`.

| variant | K1 7d | K2 7d | K3 7d | K1 30d | K2 30d | K3 30d | K4 30d |
|---|---|---|---|---|---|---|---|
| **kz** (comptime + `@Vector` v3 + runtime dispatch, HW CRC) | 5.44 | 7.90 | 7.43 | 19.46 | 30.75 | 29.59 | 66.76 |
| runtime-width unpack loop (`KZ_UNPACK=generic`) | 8.02 | 9.58 | 7.90 | 29.97 | 38.91 | 33.02 | 73.36 |
| comptime scalar unpack, no `@Vector` (`KZ_UNPACK=scalar`) | 6.51 | 8.45 | 7.51 | 23.69 | 33.89 | 31.27 | 68.52 |
| dispatch forced to baseline (`KZ_CPU=base`) | 13.55 | 12.51 | 16.34 | 55.80 | 49.71 | 71.03 | 162.80 |
| std CRC-32C in the baseline object (`KZ_CRC=base`) | 12.54 | 11.76 | 15.99 | 43.81 | 42.02 | 69.62 | 160.67 |
| no CRC checks (`KZ_NOCRC=1`) | 5.32 | 7.71 | 6.90 | 18.82 | 31.16 | 30.12 | 63.73 |
| whole program `-Dcpu=x86_64_v3` (no dispatch) | 5.44 | 7.75 | 7.14 | 19.17 | 30.36 | 29.51 | 66.10 |
| ReleaseSafe (`-Dsafety`) | 6.33 | 8.62 | 7.76 | 22.26 | 33.84 | 31.77 | 75.62 |

Two more variants matched "dispatch forced to baseline" within noise: the `@Vector` unpack on the baseline CPU
(`KZ_BASEVEC=1`), and a build without the v3 object (`-Dv3=false`). All variants peak at 13-15 MiB on 1 thread and
23-25 MiB on 4 threads. The 4-thread table is in the JSON.

- **comptime per-width unpack:**
  - Micro benchmark: 2-3.3x per value over a runtime-width loop (`results/unpackbench.txt`).
  - End to end: K1 30d drops from 30.0 to 23.7 ms.
- **`@Vector` (x86-64-v3):**
  - Micro benchmark: another 3-5x per value at widths up to 24 (w=11: 0.54 → 0.11 ns/value).
  - End to end: K1 30d drops from 23.7 to 19.5 ms.
  - On baseline SSE2 it only helps byte-aligned widths, because there is no variable per-lane shift.
- **Runtime dispatch:**
  - Dispatching only the hot functions (vector unpack and CRC) is as fast as compiling the whole program for v3, and the
    binary still runs on any x86-64.
  - Without the v3 object everything runs 2-2.5x slower, and almost all of that is CRC.
- **CRC-32C from std:**
  - Hardware CRC runs at 9.78 GB/s and std's generic table version at 0.38 GB/s (`results/crcbench.txt`).
  - std picks the SSE4.2 version at compile time only, so a baseline binary gets the slow one unless something like the
    v3 object dispatches it.
  - CRC is verified on every section read, as in Go.
- **zstd from std:** `std.compress.zstd.Decompress` decodes every dict and edge section (3,249 of 13,167 sections at 1M
  are zstd), into a fixed writer.
  - It cannot verify the frame checksum (it panics if asked to), which is fine here because each section has its own
    CRC.
  - **There is no zstd encoder in std.**
- **Explicit allocators:**
  - Each worker has one 64-byte-aligned slab sized from the largest block and carved by a FixedBufferAllocator into
    column buffers.
  - Each worker also has an arena per query, reset with `.retain_capacity`. Requests get an arena each, and long-lived
    store metadata has its own.
  - With `KZ_COUNTALLOC=1`, a warm query makes **0-5 heap allocations** whatever the number of blocks (arena growth
    only). The first K2 makes 18 because it builds the visitor index.
  - The SafeAllocator in Debug caught a mismatched-alignment free and leaks at exit.
- **std.Thread pool:**
  - `std.Thread.Pool` no longer exists in 0.17. Work is spread with `Io.Group.async` on the `Io.Threaded` pool, with an
    atomic part counter.
  - 1 → 4 threads gives 2.0-4.0x.
- **Static musl:** this is the default with `-Dtarget=x86_64-linux-musl`. No libc or cross toolchain is needed.

## Correctness

Final runs use the release binary, with Zig and Rust B both checked against Go v3 (`scripts/final-diff.sh`, logs in
`results/correctness/`):

| data | queries | threads | Zig vs Go | Rust B vs Go |
|---|---|---|---|---|
| 1M | 4 × 300 | 4 | **0 differences** | 0 |
| 1M | 4 × 300 | 1 | **0 differences** | 0 |
| 10M | 4 × 50 | 4 | **0 differences** | 0 |
| 10M | 4 × 50 | 1 | **0 differences** | 0 |

What the generated queries cover (`kz.py gen`):

- local-midnight ranges and arbitrary-microsecond bounds;
- 20% of bounds placed exactly on an event timestamp, or 1 µs after one (sampled with goref's `sample_ts`);
- empty and inverted ranges, and ranges outside the data;
- nonexistent paths and countries;
- K4 in America/New_York, Europe/Berlin, Asia/Kathmandu, Australia/Lord_Howe (half-hour DST), Pacific/Apia and UTC,
  across the March DST switch.

The same differential had also passed earlier on Debug builds.

**Bugs the differential runner caught: none.** It found 0 differences on its first run. Three bugs were found before
it, by other checks:

| # | bug | caught by |
|---|---|---|
| A | 11 rollup sections instead of 14, so every section index was off | header validation, on the first `kz check` |
| B | `@min(x, 4096)` has type `u13`, so `16 * want` overflowed | Debug overflow panic on the first K2 |
| C | 64-byte-aligned slab freed as `[]u8` | SafeAllocator, at exit |

The runner does have teeth, as a mutation check shows (`scripts/mutants.py`, `results/mutants*.json`). Each of 12 bugs
was injected into the Zig source one at a time, and the 1M differential was run against it.

- **Round 1: 8/12 caught.** Four bound-at-an-event bugs escaped, because random microsecond bounds never land on an
  event. That is why the event-aligned bounds were added.
- **Round 2: 10/12 caught.**
  - `tz-end-of-dst-inclusive` escaped because the data's 42 days hold no DST end.
  - `k4-floor-trunc` escaped because no event lands exactly on an hour boundary.
  - Both bugs are real; this data cannot show them.

## Caveat: what the speed difference is made of

The Zig kernels are specialized per query shape, while Go v3 and Rust B run general engines:

- K2 and K3 set one bit per fragment in a dense-visitor bitset and popcount at the end.
- K1 counts into a flat array indexed by path code.
- K3 filters with branchless code-equality selection and decodes path, typ and ts only for the selected rows.
- Go and Rust B instead produce per-row (group, visitor) pairs and merge partial aggregates through the same code path as
  every other query.

So the Zig-vs-Go/Rust ratio here is **language plus specialization**. The language-only effects are the variant rows
above. A Rust or Go kernel specialized the same way would close much of the gap: Rust B's K3, which is closest in shape,
is only 1.1-1.3x slower (4 and 1 threads). What Zig made cheap is how *quickly* such specialization can be written: 32 unpack kernels and
the SIMD tables from about 60 lines, and dispatch without assembler.

## Journal summary

Full journal: [JOURNAL.md](JOURNAL.md).

- **Wall time:** 23 min from task to 0 differences at 1M; about 1 h including Rust B, benchmarks, the variant and
  mutation runs, and the write-up.
  - 07:10 task in.
  - 07:30 first successful compile.
  - 07:33 1M differential passes with 0 differences.
  - 07:46-08:03 benchmarks and build times.
- **Easy:**
  - comptime specialization, `@Vector` with comptime-built shuffle tables, and static musl out of the box;
  - the separate-object trick for runtime dispatch;
  - explicit allocators, which make "zero allocations per block" easy to reach and to prove;
  - Debug safety checks, which caught 2 of the 3 bugs at once.
- **Fought back:**
  - Zig 0.17 API churn: `std.Io` everywhere, `main(init: std.process.Init)`, no `std.Thread.Pool` or `Thread.Mutex`,
    `.fast`/`.debug` instead of `ReleaseFast`/`Debug`, unmanaged containers.
  - Comptime-int type narrowing (`@min` → `u13`, `comptime w: u6`).
  - Missing in std: a POSIX TZ footer evaluator (Go's rule code had to be ported, about 150 lines), per-function target
    features, a zstd encoder, and zstd checksum verification.
  - A release rebuild is 20 s for any edit.
- **Knowledge gaps:** my Zig knowledge stopped around 0.14/0.15. I read `lib/std` (Io, process, Thread, compress.zstd,
  hash.crc, tz, PriorityQueue) before writing code, and only one churn error reached the compiler. Without that step it
  would have been dozens.
- **Compiler errors:** 5 root causes over 4 failed compiles, all before the first run. After that, everything compiled on
  the first try.

## Verdict

**How Zig feels for an agent-written engine.** Zig was a very good fit for the kernel part:

- The code is short and explicit.
- comptime replaces the code generation or macros Go and Rust need for per-width kernels.
- Allocation behaviour is visible and testable.
- Debug builds catch the overflow, bounds and allocator mistakes an agent makes, at once and with a stack trace.

The cost is churn. An agent's prior knowledge of std is a version or two stale, so it must read the installed std
source first, and the language gives no help with that.

**What the whole store would take:**

- **zstd encoding:** no encoder in std, so it means a C zstd dependency through the build system, or writing an encoder.
- **TZ:** the ported POSIX rule evaluator stays.
- **CPU dispatch:** the object-per-CPU-level pattern for every kernel that wants AVX2.
- **Missing infrastructure:** all write-path code (ingest, compaction, WAL and fsync discipline, crash tests), plus an
  HTTP server, all of it built on a std that changes each release. Go and Rust have stable libraries for this.

A whole store would be roughly the size of Go v3 (about 9k lines, 4-5x this spike) and would have to pin one Zig release;
it is feasible. I would still keep Go or Rust for the store and treat Zig as a candidate for a kernel library, called
through the C ABI, rather than for the whole service.
