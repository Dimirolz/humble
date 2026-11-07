#!/bin/bash
# The final numbers beyond stepbench: fresh ingest in both setups, open, flush, small scans, lifecycle.
cd "$(dirname "$0")/.."
R=results/final; mkdir -p $R
scripts/stepbench.py final || exit 1
D=/tmp/runs/data/final-10m
rm -rf $D; mkdir -p $D
bin/hstore gen-stream -rows 10000000 | /usr/bin/time -v -o $R/ingest-stdin.time bin/hstore ingest -stdin -out $R/ingest-stdin.json $D
rm -rf $D; mkdir -p $D
/usr/bin/time -v -o $R/ingest-inprocess.time bin/hstore ingest -rows 10000000 -out $R/ingest-inprocess.json $D
echo "{\"log\":$(du -sb $D/log | cut -f1),\"parts\":$(du -sb $D/parts | cut -f1)}" > $R/disk.json
bin/hstore verify $D | tee $R/verify.txt
bin/hstore scrub $D | tee $R/scrub.txt
evict() { find "$1" -type f -print0 | xargs -0 -I{} dd of={} oflag=nocache conv=notrunc,fdatasync count=0 status=none; }
evict $D; bin/hstore bench-open -out $R/open-cold.json $D
bin/hstore bench-open -out $R/open-warm.json $D
bin/hstore bench-flush -n 30 -out $R/flush.json $D
bin/hstore bench-small -out $R/small.json $D
bin/hstore verify $D | tee -a $R/verify.txt
bin/hstore bench-lifecycle -out $R/lifecycle.json $D
bin/hstore verify $D | tee -a $R/verify.txt
echo "{\"log\":$(du -sb $D/log | cut -f1),\"parts\":$(du -sb $D/parts | cut -f1)}" > $R/disk-after-lifecycle.json
echo FINALDONE
