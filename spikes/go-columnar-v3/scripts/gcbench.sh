#!/bin/bash
# Step 6: GC settings alone, on the final binary. One line per setting and workload.
D=${1:-/tmp/runs/data/step-10m}
OUT=${2:-results/steps/step6-gc.txt}
cd "$(dirname "$0")/.."
: > "$OUT"
while read -r label envs; do
  q=$(env $envs bin/hstore bench-queries -runs 15 -out /tmp/gc-q.json "$D" >/dev/null 2>&1; python3 - <<PY
import json
d=json.load(open('/tmp/gc-q.json'))
t=d['timings']
print('warm %.0f peak %.0f heap %.0f gc_cpu %.3f sum30_p50 %.0f' % (d['rss_warm_mib'],d['peak_rss_mib'],d['go_heap_mib'],d.get('gc_cpu_share',0),sum(v[0] for k,v in t.items() if k.endswith('30d'))))
PY
)
  rb=$(env $envs /usr/bin/time -v bin/hstore rebuild "$D" 2>&1 | awk '/Maximum resident/{m=$NF/1024} /Elapsed/{e=$NF} END{printf "rebuild_peak %.0f in %s",m,e}')
  echo "$label: $q; $rb" | tee -a "$OUT"
done <<'CFG'
default X=1
GOGC=50 GOGC=50
GOGC=25 GOGC=25
GOMEMLIMIT=64MiB GOMEMLIMIT=64MiB
GOMEMLIMIT=128MiB GOMEMLIMIT=128MiB
GOMEMLIMIT=256MiB GOMEMLIMIT=256MiB
CFG
