#!/bin/bash
# The long correctness runs on the final code. Results go to results/correctness/.
cd "$(dirname "$0")/.."
R=results/correctness
L=$R/long-runs.log; : > $L
step() { echo "== $(date -u +%T) $1" | tee -a $L; shift; "$@" 2>&1 | tail -6 | cut -c1-300 | tee -a $L; echo "exit ${PIPESTATUS[0]}" | tee -a $L; }
export GOFLAGS=
step "store unit tests" env CGO_ENABLED=0 go test -count=1 ./store
step "crash loop, 500 kills" env CGO_ENABLED=0 CRASH_ITERS=500 go test -count=1 -timeout 3000s ./crashtest -v -run TestCrashLoop
step "crash loop, rebuild failpoints, 120 kills" env CGO_ENABLED=0 CRASH_ITERS=120 CRASH_ONLY=rebuild- go test -count=1 -timeout 1500s ./crashtest -v -run TestCrashLoop
step "power loss, 3000 seeds x 5 cuts" env CGO_ENABLED=0 POWERLOSS_ITERS=3000 go test -count=1 -timeout 3000s ./store -run 'TestPowerLoss|TestIOErrors' -v
step "race, 180 s" env CGO_ENABLED=1 RACE_SECONDS=180 go test -count=1 -race -timeout 900s ./store -run TestConcurrent -v
F=$R/fuzz.log; : > $F
for z in FuzzLogFrames FuzzDecodeRecord FuzzRecoverLog FuzzPartFile FuzzPartSections FuzzPartSectionsV3 FuzzPropValue; do
  echo "== $z" >> $F
  CGO_ENABLED=0 go test ./store -run '^$' -fuzz "^$z\$" -fuzztime 90s -fuzzminimizetime 10x 2>&1 | tail -3 | cut -c1-240 >> $F
done
echo "fuzz done: $(grep -c '^ok\|^PASS' $F) lines ok, $(grep -c 'FAIL' $F) failing" | tee -a $L
. scripts/env-oracle.sh
step "differential, 150 seeds" bash -c "cd oracle && DIFF_SEEDS=150 go test -count=1 -timeout 3000s -run 'TestDifferential|TestPreviousRange' -v ."
echo LONGDONE | tee -a $L
