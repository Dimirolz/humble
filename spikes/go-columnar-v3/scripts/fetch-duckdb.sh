#!/bin/bash
# Fetches the official prebuilt libduckdb.so for the DuckDB version duckdb-go/v2 binds.
# Output: .duckdb/libduckdb.so (gitignored). Idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${DUCKDB_VERSION:-v2.0.0}"
mkdir -p .duckdb
if [ -f .duckdb/libduckdb.so ] && [ "$(cat .duckdb/VERSION 2>/dev/null)" = "$VER" ]; then echo "have $VER"; exit 0; fi
# v2 releases publish duckdb-shared-libs-<platform>.tar.gz; older ones libduckdb-linux-amd64.zip.
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
B="https://github.com/duckdb/duckdb/releases/download/$VER"
if curl -fsSL -o "$T/lib.tgz" "$B/duckdb-shared-libs-linux-amd64.tar.gz"; then
  tar -xzf "$T/lib.tgz" -C "$T"
else
  curl -fsSL -o "$T/lib.zip" "$B/libduckdb-linux-amd64.zip"
  unzip -qo "$T/lib.zip" -d "$T"
fi
cp "$(find "$T" -name 'libduckdb.so*' | head -1)" .duckdb/libduckdb.so
echo "$VER" > .duckdb/VERSION
ls -l .duckdb
