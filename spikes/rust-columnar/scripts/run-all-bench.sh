#!/bin/bash
# All benchmark runs, in priority order, into /tmp/runs/rbench (resumable).
cd "$(dirname "$0")"
B=/tmp/runs/bench
set -x
# 1. Go v3 vs Rust A: everything, 1 and 4 threads.
./bench.py --engines go=$B/hstore,rsA=$B/rsA-mi streams ingest check open queries rebuild allocs hc || exit 1
# 2. Rust B (with and without mmap, with and without PGO) next to Go and A.
./bench.py --share rsA --engines go=$B/hstore,rsA=$B/rsA-mi,rsB=$B/rsB,rsBpgo=$B/rsBpgo,rsBnommap=$B/rsBnommap,rsBnommappgo=$B/rsBnommappgo ingest open queries rebuild || exit 1
./bench.py --share rsA --threads 4 --countalloc $B/rsB-count --engines rsA=$B/rsA-mi,rsBnommappgo=$B/rsBnommappgo allocs || exit 1
# 3. Each optimization alone on top of A (4 threads).
./bench.py --share rsA --threads 4 --engines rsA=$B/rsA-mi,rsAbucket=$B/rsAbucket,rsAkernel=$B/rsAkernel,rsAsimd=$B/rsAsimd,rsAwidths=$B/rsAwidths,rsAmmap=$B/rsAmmap,rsAlto=$B/rsAlto queries || exit 1
# 4. Allocators (musl malloc, mimalloc with purging, jemalloc, glibc) on A.
./bench.py --share rsA --engines rsA=$B/rsA-mi,rsAmusl=$B/rsA-musl,rsAmipurge=$B/rsAmipurge,rsAje=$B/rsA-je,rsAglibc=$B/rsA-glibc --threads 4 ingest queries || exit 1
# 5. zstd decoders: libzstd (C) vs ruzstd.
./bench.py --share rsA --engines rsAc=$B/rsAc,rsAruz=$B/rsAruz decode || exit 1
echo ALLBENCHDONE
