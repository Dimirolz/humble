# The core

Ingest, storage formats, queries and the product's rules as one Wasm module (`hbcore.wasm`), written in Rust. The Worker calls it through `src/core/wasm.ts`.

```
./build.sh          # writes hbcore.wasm (opt-level 3, LTO, wasm-opt -O3); the build is reproducible
./build.sh test     # unit tests
VARIANT=s ./build.sh    # smaller and a little slower; also z, o3simd
```

Needs rustup (`rust-toolchain.toml` pins the version) and wasm-opt (binaryen on PATH, else `npx binaryen@132`).

- `hbcore/`: the library, `no_std` + `alloc`, `#![forbid(unsafe_code)]`.
  - `api.rs`: the operations and the message format `u32 json_len | json | u32 n | u32 len[n] | bufs`.
  - `ingest.rs`: payload, URL cleaning, user agent, bot rules, visitor id. `sha256.rs`: the hash for it.
  - `event.rs`: event records. `day.rs`: a day as 47 columns (HBD1). `seg.rs`: stored segments (HBD2: metadata, rollups and
    columns, each chunk compressed on its own, `codec.rs`). `rollup.rs`: rollups (HBR2). `merge.rs`: merging
    segments by visitor and splitting them into shards. `enc.rs`: varints and bit packing.
  - `query.rs`: compile, plan and execute (scan, rollups, merge with the log tail). `fx.rs`: one day under a filter set.
  - `json.rs`: a strict JSON reader and the writers.
- `rules/`: what the product decides, for all targets: `traffic.rs` agent, bot or person, `networks.rs`, `channels.rs`, and the
  lists of names (`agents.rs` is generated). `api.rs`: the same as operations 20-22 of the module. Pure functions, `no_std`.
- `app/`: the product without a host, on top of `hbcore` and `rules` (`docs/TARGETS.md`): requests, access, MCP, ingest and compaction
  over a storage interface. The Worker does not use it; `targets/vps` does. Not part of `hbcore.wasm`.
- `wasm/`: the `hb_*` exports, a bump allocator that `hb_reset` rewinds, and the panic handler. The only `unsafe` code.

Every decoder is total: arbitrary bytes give an error or values, never a panic. The reader must keep accepting stored segments.
