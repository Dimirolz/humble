#!/bin/bash
# The agent build loop, Go v3 vs Rust: cold build, incremental build after a one-line edit, test
# suite. Go runs in a copy of go-columnar-v3 (left untouched); Rust in a copy too (own target dir).
set -e
export PATH=$HOME/.cargo/bin:$PATH
R=/tmp/runs/buildloop; PART=${PART:-all}
[ "$PART" = all ] && rm -rf $R; mkdir -p $R
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
rm -rf $R/go $R/gocache; cp -r $ROOT/go-columnar-v3 $R/go
[ "$PART" = go ] || rsync -a --exclude target --exclude .duckdb --exclude results $ROOT/rust-columnar/ $R/rs/
t() { local s=$(date +%s.%N); "$@" > $R/last.log 2>&1 || { echo "FAILED: $*"; tail -5 $R/last.log; }; echo "$(echo "$(date +%s.%N) - $s" | bc)"; }
out() { echo "$1 $2" | tee -a $R/results.txt; }
cd $R/go
export GOCACHE=$R/gocache GOFLAGS=-mod=mod CGO_ENABLED=0
out go_cold_build "$(t go build -o $R/hstore ./cmd/hstore)"
echo 'var buildLoopEdit = 1' >> store/scan.go
out go_incr_build "$(t go build -o $R/hstore ./cmd/hstore)"
out go_vet "$(t go vet ./store)"
out go_test_store_first "$(t go test -count=1 ./store)"
out go_test_store_again "$(t go test -count=1 ./store)"
[ "$PART" = go ] && { echo BUILDLOOPDONE; exit 0; }
cd $R/rs
export CARGO_TARGET_DIR=$R/target CARGO_HOME=$HOME/.cargo
out rs_cold_release_build "$(t cargo build -q --release -p rstore)"
out rs_cold_dev_build "$(t cargo build -q -p rstore)"
echo '// build loop edit' >> store/src/scan.rs
out rs_incr_release_build "$(t cargo build -q --release -p rstore)"
out rs_incr_dev_build "$(t cargo build -q -p rstore)"
out rs_check_after_edit "$(echo '// e2' >> store/src/scan.rs; t cargo check -q -p hstore)"
out rs_test_build_and_run "$(t cargo test -q --release -p hstore)"
out rs_test_again "$(t cargo test -q --release -p hstore)"
out rs_cold_dist_lto_build "$(rm -rf $R/target; t cargo build -q --profile dist-lto -p rstore)"
echo BUILDLOOPDONE
