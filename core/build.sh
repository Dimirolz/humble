#!/bin/sh
# Builds the core: hbcore.wasm (Rust -> wasm32-unknown-unknown -> wasm-opt) next to this script, and the
# native static binary target/x86_64-unknown-linux-musl/release/hbcore (for tests and the Go wazero host).
#   ./build.sh                 the shipped build (opt-level 3, wasm-opt -O3; simd128 measured no faster)
#   ./build.sh test            unit tests (native)
#   VARIANT=s|z ./build.sh     smaller builds (opt-level s/z, wasm-opt -Os/-Oz); VARIANT=o3simd; OUT=path
# Needs rustup (rust-toolchain.toml pins the version) and wasm-opt (binaryen; falls back to npx binaryen).
set -e
cd "$(dirname "$0")"
if [ "$1" = test ]; then exec cargo test -p hbcore; fi
VARIANT=${VARIANT:-o3}
TGT=${CARGO_TARGET_DIR:-target}
OUT=${OUT:-hbcore.wasm}
case $VARIANT in
  o3simd) PROFILE=release; FLAGS="-C target-feature=+simd128"; OPT=-O3 ;;
  o3)     PROFILE=release; FLAGS=""; OPT=-O3 ;;
  z)      PROFILE=wasm-z;  FLAGS=""; OPT=-Oz ;;
  s)      PROFILE=wasm-s;  FLAGS=""; OPT=-Os ;;
  *) echo "unknown VARIANT $VARIANT" >&2; exit 2 ;;
esac
RUSTFLAGS="$FLAGS" cargo build -q --profile $PROFILE -p hbwasm --target wasm32-unknown-unknown
WASM_OPT=${WASM_OPT:-$(command -v wasm-opt || true)}
FEAT="--enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types"
case $FLAGS in *simd128*) FEAT="$FEAT --enable-simd" ;; esac
if [ -n "$WASM_OPT" ]; then
  "$WASM_OPT" $OPT $FEAT --strip-debug --strip-producers $TGT/wasm32-unknown-unknown/$PROFILE/hbwasm.wasm -o "$OUT"
else
  npx -y -p binaryen@132 wasm-opt $OPT $FEAT --strip-debug --strip-producers $TGT/wasm32-unknown-unknown/$PROFILE/hbwasm.wasm -o "$OUT"
fi
[ -n "$NO_NATIVE" ] || cargo build -q --release -p hbcore-cli --target x86_64-unknown-linux-musl
