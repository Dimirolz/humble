#!/bin/bash
# Main interleaved benchmark (Zig vs Go v3 vs Rust B), then the Zig feature variants. Outputs to results/.
set -e
cd "$(dirname "$0")/.."
B=/tmp/runs/bin; V=/tmp/runs/kzv; D=/tmp/runs/data/10m
python3 scripts/kz.py bench --data $D --out results/bench-10m.json --reps 5 --runs 30 --threads 1,4 \
  --eng kz=$B/kz --eng go=$B/goref --eng "rustB=/tmp/runs/bench/rsBfinal serve"
python3 scripts/kz.py bench --data $D --out results/variants-10m.json --reps 3 --runs 20 --threads 1,4 \
  --eng kz=$B/kz \
  --eng "generic-unpack=env KZ_UNPACK=generic $B/kz" \
  --eng "comptime-scalar=env KZ_UNPACK=scalar $B/kz" \
  --eng "no-dispatch=env KZ_CPU=base $B/kz" \
  --eng "vector-on-baseline=env KZ_CPU=base KZ_BASEVEC=1 $B/kz" \
  --eng "crc-software=env KZ_CRC=base $B/kz" \
  --eng "no-crc=env KZ_NOCRC=1 $B/kz" \
  --eng "whole-v3=$V/v3whole/bin/kz" \
  --eng "no-v3-object=$V/nov3/bin/kz" \
  --eng "release-safe=$V/safe/bin/kz"
echo BENCHDONE
