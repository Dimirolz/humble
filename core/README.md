# hbcore (Rust)

The analytics core as one Wasm module, shared by the Worker, the browser dashboard and the Go wazero
host. It replaced the v0.1 Zig core behind the same ABI and byte formats: the TS adapter, the Worker and
the dashboard did not change.

```
./build.sh          # hbcore.wasm (opt-level 3, fat LTO, wasm-opt -O3) + native static CLI (musl)
./build.sh test     # unit tests
VARIANT=s ./build.sh            # smaller, about 5-10% slower; VARIANT=z|o3simd too
```

Needs rustup (`rust-toolchain.toml` pins 1.99.1 and the two targets) and wasm-opt (binaryen on PATH,
else `npx binaryen@132`).

## Layout

- `hbcore/`: the library, `no_std` + `alloc`, `#![forbid(unsafe_code)]`.
  - `api.rs`: the ops (1 ingest, 2 compact, 3 plan, 4 execute, 5 info, 6 events, 7 l0 part, 8 merge / split /
    seal, 9 inflate, 10 day rollup) and the message format
    `u32 json_len | json | u32 n | u32 len[n] | bufs`.
  - `ingest.rs`: payload, URL, UA, bots and visitor id. `sha256.rs`: SHA-256 for the visitor id.
  - `seg.rs`: HBD2 segments (META + 20 rollup sections + 47 columns, each chunk compressed alone; `codec.rs`:
    LZ4, DEFLATE behind the `deflate` feature). `merge.rs`: k-way merge of segments by visitor, shard split.
    `rollup::sum`: the day rollup of disjoint shards (byte-identical to building the whole day).
  - `event.rs`: v3 event records. `day.rs`: HBD1 day blobs (47 columns). `rollup.rs`: HBR2 rollups.
    `enc.rs`: varints and bit packing.
  - `query.rs`: compile, plan (rollup sections, columns per day) and execute (scan, rollups, tail merge).
  - `json.rs`: a strict JSON reader that matches Zig `std.json` (errors, duplicate fields, number rules,
    re-stringified props) and the JSON writers.
- `wasm/`: the `hb_*` exports, a bump allocator that `hb_reset` rewinds, and the panic handler. This is
  the only `unsafe` code: the `GlobalAlloc` impl and two `impl Sync` for single-threaded wasm32.
- `cli/`: a native frame CLI (`u32 op | u32 len | req` on stdin, `u32 status | u32 len | resp` on stdout).
- `tests/`: `boundary_queries.py` (time-boundary specs), `coverage_queries.py` (metric subsets and
  several filters on the grouped dimension), `dual.ts` (byte identity of every call against a reference
  core, plus fuzzing), and `mutants.py` (the mutation check).

Size (v0.2, o3): 298,356 B raw / 119,790 B gzip -9 (v0.1: 217,491 / 91,841). The growth is HBD2, LZ4,
merge/split/seal and the day rollup. With `--features hbcore/deflate`: 332,815 / 134,316.

## Verification

- Differential against Go v3 (`oracle/`, `scripts/core-diff.ts`): random 320, boundary 400 and coverage
  256 queries, with Node rollups on, scan-only and tail-merge, the Worker over D1, and the browser.
- `tests/dual.ts` checks byte identity against the v0.1 Zig core: blobs, rollups, events and replies on the
  full flow, plus fuzzed blobs and messages. Malformed host JSON can give a different error name, since
  Zig parses in a streaming order and this reader validates first. Both cores reject the same inputs.
- Behaviour change from v0.1 (the Zig core had the same bug): a query with a `metrics` subset now zeroes
  the unselected metrics before ordering and drops groups with nothing left, as v3 does. The dashboard
  does not send `metrics`.
