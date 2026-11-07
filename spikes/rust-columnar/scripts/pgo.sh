#!/bin/bash
# Stage B PGO: instrumented B build, training on the 1M dataset (ingest, dashboard + random queries,
# funnels/retention inside the specs, rebuild), then B rebuilt with the merged profile -> rsBpgo.
# RUSTFLAGS replaces the target rustflags of .cargo/config.toml, so the static flags are repeated.
set -e
export PATH=$HOME/.cargo/bin:$PATH
cd "$(dirname "$0")/.."
T=x86_64-unknown-linux-musl
OUT=/tmp/runs/bench
P=/tmp/runs/pgo
PROFDATA=$(ls ~/.rustup/toolchains/stable-*/lib/rustlib/x86_64-unknown-linux-gnu/bin/llvm-profdata)
FEATS=${FEATS:-hstore/bucket,hstore/kernel,hstore/simd,hstore/widths,hstore/mmap}
NAME=${NAME:-rsBpgo}
# e.g. CARGO_EXTRA="--no-default-features --features jemalloc" for the jemalloc build
CARGO_EXTRA=${CARGO_EXTRA:-}
STATIC="-C target-feature=+crt-static -C relocation-model=static"
rm -rf $P; mkdir -p $P/raw
RUSTFLAGS="$STATIC -Cprofile-generate=$P/raw" cargo build -q -p rstore --profile dist-lto --target $T --target-dir target/v-pgo-gen --features $FEATS $CARGO_EXTRA
G=target/v-pgo-gen/$T/dist-lto/rstore
D=$P/data
$OUT/hstore gen-stream -rows 1000000 > $P/stream.bin
mkdir -p $D; $G ingest -stdin -out $P/i.json $D < $P/stream.bin
$G bench-queries -runs 5 -specs $OUT/specs.json -out $P/q.json $D
HSTORE_THREADS=1 $G bench-queries -runs 2 -specs $OUT/specs.json -out $P/q1.json $D
$G bench-rebuild -out $P/r.json $D
$PROFDATA merge -o $P/merged.profdata $P/raw
RUSTFLAGS="$STATIC -Cprofile-use=$P/merged.profdata -Cllvm-args=-pgo-warn-missing-function" cargo build -q -p rstore --profile dist-lto --target $T --target-dir target/v-pgo-use --features $FEATS $CARGO_EXTRA
cp target/v-pgo-use/$T/dist-lto/rstore $OUT/$NAME
rm -rf $D $P/stream.bin
echo "built $NAME"
