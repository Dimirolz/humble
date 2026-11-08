#!/bin/bash
# Cold and incremental build times of Zig (kz), Go (goref = Go v3 store + driver) and Rust B (rstore, B features).
# One-line edits are reverted with git checkout. Output: results/buildtimes.txt
set -u
cd "$(dirname "$0")/.."
K=$PWD; R=$K/../rust-columnar; G=$K/goref
OUT=$K/results/buildtimes.txt; : > $OUT
t() { local name=$1; shift; local s=$(date +%s.%N); "$@" > /tmp/bt.log 2>&1; local rc=$?; local e=$(date +%s.%N); printf "%-55s %7.1f s rc=%d\n" "$name" $(python3 -c "print($e-$s)") $rc | tee -a $OUT; }
export PATH=$HOME/.cargo/bin:$PATH
# Zig
rm -rf .zig-cache zig-out ~/.cache/zig
t "zig: cold, empty global cache (build runner, compiler-rt, musl)" zig build -Drelease
rm -rf .zig-cache zig-out
t "zig: cold project, warm global cache" zig build -Drelease
sed -i 's/hour_us) + 64);/hour_us) + 65);/' src/kernels.zig
t "zig: one-line edit in kernels.zig, release" zig build -Drelease
git checkout -q src/kernels.zig
t "zig: revert edit, release" zig build -Drelease
t "zig: debug build (after release)" zig build
sed -i 's/hour_us) + 64);/hour_us) + 65);/' src/kernels.zig
t "zig: one-line edit, debug" zig build
git checkout -q src/kernels.zig
t "zig: build + run unit tests (debug)" zig build test
zig build -Drelease
# Go
(cd $G && go clean -cache)
t "go: cold (go clean -cache; modules downloaded)" sh -c "cd $G && CGO_ENABLED=0 go build -ldflags='-s -w' -o /tmp/goref ."
sed -i '201s|n+n/4|n+n/5|' ../go-columnar-v3/store/scan.go
t "go: one-line edit in store/scan.go" sh -c "cd $G && CGO_ENABLED=0 go build -ldflags='-s -w' -o /tmp/goref ."
git checkout -q ../go-columnar-v3/store/scan.go
# Rust B (without the PGO training pass)
RF="--no-default-features --features jemalloc,hstore/bucket,hstore/kernel,hstore/simd,hstore/widths"
rm -rf $R/target/bt
t "rust B: cold (dist-lto, musl, B features, no PGO)" sh -c "cd $R && cargo build -q -p rstore --profile dist-lto --target x86_64-unknown-linux-musl --target-dir target/bt $RF"
sed -i '261s/$/ \/\/ edit/' $R/store/src/scan.rs
t "rust B: one-line edit in store/src/scan.rs (dist-lto)" sh -c "cd $R && cargo build -q -p rstore --profile dist-lto --target x86_64-unknown-linux-musl --target-dir target/bt $RF"
git checkout -q $R/store/src/scan.rs
echo BTDONE >> $OUT
