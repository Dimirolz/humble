#!/bin/bash
# Usage: run.sh ROWS RESULTS_DIR DATA_DIR. Runs ingest -> (cold) query -> micro per engine.
set -u
cd "$(dirname "$0")"
ROWS=$1; OUT=$2; DATA=$3; RUNS=${RUNS:-50}; MICRO=${MICRO:-30}
mkdir -p "$OUT"
# /proc/sys/vm/drop_caches is read-only in this container: evict just the data files.
cold() { sync; find "$1" -type f -exec dd of={} oflag=nocache conv=notrunc,fdatasync count=0 status=none \; ; }
one() { # label binary ingest-flags
  local label=$1 bin=$2; shift 2
  local dir="$DATA/$label"
  echo "== $label"
  "$bin" -label "$label" -rows "$ROWS" -dir "$dir" -o "$OUT/$label.ingest.json" "$@" ingest || { echo "FAILED ingest $label"; return 1; }
  cold "$dir"
  "$bin" -label "$label" -dir "$dir" -runs "$RUNS" -o "$OUT/$label.query.json" query | cut -c1-300 || echo "FAILED query $label"
  # threads=1 re-run for DuckDB: the naive store is single-threaded
  if [ "${label#duck}" != "$label" ]; then
    cold "$dir"
    "$bin" -label "$label-t1" -threads 1 -dir "$dir" -runs "$RUNS" -o "$OUT/$label-t1.query.json" query | cut -c1-300 || echo "FAILED query $label-t1"
  fi
  "$bin" -label "$label" -dir "$dir" -runs "$MICRO" -o "$OUT/$label.micro.json" micro | cut -c1-300 || echo "FAILED micro $label"
}
./bin/naive -rows "$ROWS" -o "$OUT/generator.gen.json" gen
one naive ./bin/naive
one duck-arrival-idx ./bin/duck -index -order arrival
one duck-sorted ./bin/duck -order sorted
[ -n "${SKIP_PIN:-}" ] || one duck18-arrival-idx ./bin/duck18 -index -order arrival
rm -f "$OUT/generator.gen.json"
go run ./cmd/report "$OUT" > "$OUT/report.md"
echo DONE
