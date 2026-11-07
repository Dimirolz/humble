#!/bin/bash
# bench.sh ROWS RESULTS_DIR DATA_DIR RUNS: every phase in its own process. Writes JSON into RESULTS_DIR.
set -eu
ROWS=$1; R=$2; D=$3; RUNS=${4:-30}
B="$(cd "$(dirname "$0")/.." && pwd)/bin"
export LD_LIBRARY_PATH="$(cd "$(dirname "$0")/.." && pwd)/.duckdb"
mkdir -p "$R"; rm -rf "$D"; mkdir -p "$D"
evict() { find "$1" -type f -print0 | xargs -0 -I{} dd of={} oflag=nocache conv=notrunc,fdatasync count=0 status=none; }
size() { du -sb "$1" | cut -f1; }
stamp() { echo "$(date -u +%T) $*"; }

stamp own ingest
"$B/hstore" ingest -rows "$ROWS" -out "$R/own_ingest.json" "$D/own"
echo "{\"log\":$(size "$D/own/log"),\"parts\":$(size "$D/own/parts")}" > "$R/own_disk.json"
"$B/hstore" verify "$D/own" | tee "$R/own_verify.txt"
stamp own open
evict "$D/own"; "$B/hstore" bench-open -out "$R/own_open_cold.json" "$D/own"
"$B/hstore" bench-open -out "$R/own_open_warm.json" "$D/own"
stamp own queries
evict "$D/own"; "$B/hstore" bench-queries -runs "$RUNS" -out "$R/own_queries.json" "$D/own"
stamp own flush
"$B/hstore" bench-flush -n 30 -out "$R/own_flush.json" "$D/own"
"$B/hstore" bench-small -out "$R/own_small.json" "$D/own"
stamp own rebuild
"$B/hstore" verify "$D/own" >> "$R/own_verify.txt"
"$B/hstore" bench-rebuild -out "$R/own_rebuild.json" "$D/own"
"$B/hstore" verify "$D/own" >> "$R/own_verify.txt"
stamp own lifecycle
"$B/hstore" bench-lifecycle -out "$R/own_lifecycle.json" "$D/own"
"$B/hstore" verify "$D/own" >> "$R/own_verify.txt"
echo "{\"log\":$(size "$D/own/log"),\"parts\":$(size "$D/own/parts")}" > "$R/own_disk_after_lifecycle.json"

stamp duck ingest
"$B/duckbench" ingest -rows "$ROWS" -out "$R/duck_ingest.json" "$D/duck.db"
echo "{\"db\":$(size "$D/duck.db")}" > "$R/duck_disk.json"
stamp duck open
evict "$D/duck.db"; "$B/duckbench" bench-open -out "$R/duck_open_cold.json" "$D/duck.db"
"$B/duckbench" bench-open -out "$R/duck_open_warm.json" "$D/duck.db"
stamp duck queries
evict "$D/duck.db"; "$B/duckbench" bench-queries -runs "$RUNS" -out "$R/duck_queries.json" "$D/duck.db"
stamp duck flush
"$B/duckbench" bench-flush -n 10 -out "$R/duck_flush.json" "$D/duck.db"
stamp duck lifecycle
"$B/duckbench" bench-lifecycle -out "$R/duck_lifecycle.json" "$D/duck.db"
stamp done
