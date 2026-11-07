# source me: env for building the harness against the dynamic libduckdb.
_d="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.duckdb"
export CGO_ENABLED=1 CGO_LDFLAGS="-lduckdb -L$_d -Wl,-rpath,$_d" LD_LIBRARY_PATH="$_d" GOFLAGS="-tags=duckdb_use_lib"
