#!/bin/bash
# Builds the Stage B variants into /tmp/runs/bench/rs<name> (static musl, mimalloc unless noted):
# each optimization alone on top of A, then B = all of them. Usage: build-variants.sh [name...]
set -e
export PATH=$HOME/.cargo/bin:$PATH
cd "$(dirname "$0")/.."
OUT=/tmp/runs/bench
T=x86_64-unknown-linux-musl
build() { # name profile features [extra cargo args]
  local name=$1 prof=$2 feats=$3; shift 3
  local fl=""; [ -n "$feats" ] && fl="--features $feats"
  cargo build -q -p rstore --profile $prof --target $T --target-dir target/v-$name $fl "$@"
  cp target/v-$name/$T/$prof/rstore $OUT/rs$name
  echo "built rs$name ($prof, ${feats:-no features})"
}
ALL="${ALL:-hstore/bucket,hstore/kernel,hstore/simd,hstore/widths,hstore/mmap}"
want() { [ $# -eq 0 ] || [[ " $* " == *" $1 "* ]]; }
names="${*:-Abucket Akernel Asimd Ammap Alto Aje B}"
for n in $names; do
  case $n in
    Abucket) build Abucket dist hstore/bucket ;;
    Akernel) build Akernel dist hstore/kernel ;;
    Asimd) build Asimd dist hstore/simd ;;
    Awidths) build Awidths dist hstore/widths ;;
    Ammap) build Ammap dist hstore/mmap ;;
    Alto) build Alto dist-lto "" ;;
    Aje) build Aje dist jemalloc --no-default-features ;;
    B) build B dist-lto $ALL ;;
    Bnommap) build Bnommap dist-lto hstore/bucket,hstore/kernel,hstore/simd,hstore/widths ;;
    *) echo "unknown $n"; exit 1 ;;
  esac
done
