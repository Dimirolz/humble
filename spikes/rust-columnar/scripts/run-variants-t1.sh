#!/bin/bash
# Each Stage B optimization alone, pinned to one core (less noise than 4 cores), dashboard only,
# 5 reps, with A re-measured in the same window as rsAref.
cd "$(dirname "$0")"
B=/tmp/runs/bench
./bench.py --share rsA --threads 1 --reps 5 --modes dash --engines rsAref=$B/rsA-mi,rsAbucket=$B/rsAbucket,rsAkernel=$B/rsAkernel,rsAsimd=$B/rsAsimd,rsAwidths=$B/rsAwidths,rsAmmap=$B/rsAmmap,rsAlto=$B/rsAlto,rsBnommap=$B/rsBnommap,rsBnommappgo=$B/rsBnommappgo queries && echo VARDONE
