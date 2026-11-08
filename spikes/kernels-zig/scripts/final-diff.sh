#!/bin/sh
# Final differential with the release binary: Zig and Rust B against the Go v3 reference.
cd "$(dirname "$0")/.."
B=/tmp/runs/bin; D=/tmp/runs/data; O=results/correctness
for t in 4 1; do
  python3 scripts/kz.py diff --data $D/1m --queries results/q1m-300.jsonl --threads $t \
    --ref goref=$B/goref --eng kz="$B/kz serve" --eng "rustB=/tmp/runs/bench/rsBfinal serve" > $O/diff-1m-t$t.txt 2>&1
  python3 scripts/kz.py diff --data $D/10m --queries results/q10m-50.jsonl --threads $t \
    --ref goref=$B/goref --eng kz="$B/kz serve" --eng "rustB=/tmp/runs/bench/rsBfinal serve" > $O/diff-10m-t$t.txt 2>&1
done
echo FDDONE > $O/done
