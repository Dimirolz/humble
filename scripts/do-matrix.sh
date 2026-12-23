#!/bin/sh
# Node differential matrix for the DO log mode (scripts/do-diff.ts) against the Go v3 oracle, both
# object variants. D holds ev20k.jsonl, q320/qb400/qc/qf/qp.json and exp/expb/expc/expf/expp.json (see
# core/tests/mutants.py). Filter-set blocks come through serveFx (--fx wire, the browser's path) unless
# a run says --fx local / off. The --fx do runs answer the queries in the object itself (SiteLog.query:
# blocks first, the block cache in SQLite, etags), with late events and crash fuzz around the cache.
#   D=dir O=cforacle sh scripts/do-matrix.sh [extra do-diff args]
cd "$(dirname "$0")/.."
OUT=${TMPDIR:-/tmp}/do-matrix.$$.json
fail=0
run() {
  q=$1; e=$2; shift 2
  if ! timeout 300 node scripts/do-diff.ts $D/ev20k.jsonl $D/$q.json $OUT "$@" 2>$OUT.err; then echo "CRASH $q $*: $(tail -1 $OUT.err | cut -c1-300)"; fail=1; [ -n "$FAILFAST" ] && exit 1; return; fi
  r=$($O compare $D/$e.json $OUT | tail -1)
  echo "$q $* -> $r $(tail -1 $OUT.err | python3 -c 'import json,sys; j=json.load(sys.stdin); print({k: j[k] for k in ("acked","lost","counted","restarts","crashes","flushes","alarms")})')"
  case "$*" in *--restart\ *|*--flush-crash*) ;; *) echo "$r" | grep -q '"diffs":0' || { fail=1; [ -n "$FAILFAST" ] && exit 1; };; esac
}
# the dashboard API v1 (src/core/v1.ts) on top of a run: $D/qv.json cases (scripts/v1-ref.mjs gen), expected expv.json
runv1() {
  if ! timeout 300 node scripts/do-diff.ts $D/ev20k.jsonl $D/q320.json $OUT --fx do --v1 $D/qv.json --v1-out $OUT.v1 "$@" 2>$OUT.err; then echo "CRASH v1 $*: $(tail -1 $OUT.err | cut -c1-300)"; fail=1; return; fi
  r=$(node scripts/v1-ref.mjs compare $D/qv.json $D/expv.json $OUT.v1); echo "v1 $* -> $r"
  echo "$r" | grep -q '"diffs":0' || fail=1
}
for v in A B; do
  runv1 --variant $v "$@"
  runv1 --variant $v --late 300 --mid 0.3 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run q320 exp --variant $v "$@"
  run q320 exp --variant $v --no-rollups --part 20 --merge 50 --fanout 2 "$@"
  run qb400 expb --variant $v --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run qc expc --variant $v --tail 2500 --tail-steps 5 --chunk 4096 --part 7 --merge 30 --fanout 3 "$@"
  run qf expf --variant $v --tail 2500 --tail-steps 5 --chunk 4096 --part 7 --merge 30 --fanout 3 "$@"
  run qf expf --variant $v --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 --fx local "$@"
  run qb400 expb --variant $v --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 --fx off "$@"
  run q320 exp --variant $v --race 0.2 --crash 0.05 --restart-idle 0.05 --seed 3 --part 20 --merge 50 --fanout 2 --tail 300 "$@"
  run q320 exp --variant $v --flush-ms 5000 --crash 0.1 --restart-idle 0.1 --seed 9 --part 20 --merge 50 --fanout 2 --tail 300 "$@"
  run q320 exp --variant $v --fx do --mid 0.2 --fxc-max-bytes 300000 "$@"
  run q320 exp --variant $v --fx do --no-rollups --part 20 --merge 50 --fanout 2 "$@"
  run qb400 expb --variant $v --fx do --late 300 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run qb400 expb --variant $v --fx do --late 300 --race-query 0.5 --yield-events 1 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run qc expc --variant $v --fx do --late 200 --tail 2500 --tail-steps 5 --chunk 4096 --part 7 --merge 30 --fanout 3 "$@"
  run qf expf --variant $v --fx do --late 200 --mid 0.2 --tail 2500 --tail-steps 5 --chunk 4096 --part 7 --merge 30 --fanout 3 "$@"
  run qf expf --variant $v --fx do --no-prefer --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run qf expf --variant $v --fx do --fxc-per-day 50 --yield-events 300 --tail 2500 --part 20 --merge 50 --fanout 2 "$@"
  # raw props (the outbound/download lists): scan path only, rollups and blocks must step aside
  run qp expp --variant $v "$@"
  run qp expp --variant $v --fx do --late 200 --mid 0.2 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2 "$@"
  run q320 exp --variant $v --fx do --mid 0.3 --late 200 --race 0.2 --crash 0.05 --restart-idle 0.05 --seed 3 --part 20 --merge 50 --fanout 2 --tail 300 "$@"
  # lossy faults: only the counting invariant (acked = counted) must hold; the diff vs the oracle is expected
  run q320 exp --variant $v --restart 0.05 --flush-crash 0.01 --crash 0.05 --seed 5 --part 20 --merge 50 --fanout 2 "$@"
done
rm -f $OUT $OUT.err $OUT.v1
[ $fail = 0 ] && echo "matrix: OK" || { echo "matrix: FAIL"; exit 1; }
