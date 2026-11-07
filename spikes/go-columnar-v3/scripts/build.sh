#!/bin/bash
# Builds bin/hstore (pure Go, static) and bin/duckbench (dynamic libduckdb).
set -eu
cd "$(dirname "$0")/.."
mkdir -p bin
CGO_ENABLED=0 go build -ldflags='-s -w' -o bin/hstore ./cmd/hstore
CGO_ENABLED=0 go build -ldflags='-s -w' -o bin/crashworker ./cmd/crashworker
./scripts/fetch-duckdb.sh >/dev/null
( . scripts/env-oracle.sh; cd oracle; go build -o ../bin/duckbench ./cmd/duckbench )
ls -l bin
ldd bin/hstore 2>&1 | head -1 || true
