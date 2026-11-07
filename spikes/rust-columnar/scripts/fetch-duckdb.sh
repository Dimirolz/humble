#!/bin/bash
# Fetches the prebuilt libduckdb.so the Go oracle binds (same as go-columnar-v3/scripts/fetch-duckdb.sh),
# into spikes/rust-columnar/.duckdb (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${DUCKDB_VERSION:-v2.0.0}"
mkdir -p .duckdb
if [ -f .duckdb/libduckdb.so ] && [ "$(cat .duckdb/VERSION 2>/dev/null)" = "$VER" ]; then echo "have $VER"; exit 0; fi
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
B="https://github.com/duckdb/duckdb/releases/download/$VER"
curl -fsSL -o "$T/lib.tgz" "$B/duckdb-shared-libs-linux-amd64.tar.gz"
tar -xzf "$T/lib.tgz" -C "$T"
cp "$(find "$T" -name 'libduckdb.so*' | head -1)" .duckdb/libduckdb.so
echo "$VER" > .duckdb/VERSION
