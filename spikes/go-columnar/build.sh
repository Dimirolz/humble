#!/bin/bash
# Builds three binaries: pure-Go naive, DuckDB on current duckdb-go, DuckDB on humble's pin.
set -eu
cd "$(dirname "$0")"
mkdir -p bin
time CGO_ENABLED=0 go build -o bin/naive ./cmd/naive
time CGO_ENABLED=1 go build -o bin/duck ./cmd/duck
time CGO_ENABLED=1 go build -modfile=go.pinned.mod -tags duck18 -o bin/duck18 ./cmd/duck
ls -l bin
