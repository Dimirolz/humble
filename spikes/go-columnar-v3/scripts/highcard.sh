#!/bin/bash
# Step 4's high-cardinality case: 1M distinct paths over the whole range, v3 and v2 on equal data.
cd "$(dirname "$0")/.."
R=/tmp/runs/hc; mkdir -p $R
OUT=results/steps/highcard.txt; : > $OUT
export HSTORE_HIGHCARD_PATHS=1000000
FROM=$(python3 -c "import datetime as d;print(int(d.datetime(2025,3,13,tzinfo=d.timezone.utc).timestamp()*1e6))")
ALLF=$(python3 -c "import datetime as d;print(int(d.datetime(2024,1,1,tzinfo=d.timezone.utc).timestamp()*1e6))")
TO=$(python3 -c "import datetime as d;print(int(d.datetime(2025,4,12,tzinfo=d.timezone.utc).timestamp()*1e6))")
run() { # engine bin dir
  local e=$1 b=$2 d=$3
  rm -rf $d; mkdir -p $d
  $b ingest -rows 10000000 -out $R/$e-ing.json $d > /dev/null 2>&1
  echo "$e ingest $(python3 -c "import json;d=json.load(open('$R/$e-ing.json'));print('peak',round(d['peak_rss_mib']),'s',round(d['total_s']))") parts $(du -sm $d/parts | cut -f1) MiB" | tee -a $OUT
  /usr/bin/time -v $b rebuild $d 2>&1 | awk -v e=$e '/Maximum resident/{m=$NF/1024} /Elapsed/{t=$NF} END{printf "%s rebuild peak %.0f MiB in %s\n",e,m,t}' | tee -a $OUT
  for spec in \
    "top10_pv_30d|{\"site\":\"site-a\",\"from\":$FROM,\"to\":$TO,\"group_by\":\"path\",\"limit\":10}" \
    "top10_visitors_30d|{\"site\":\"site-a\",\"from\":$FROM,\"to\":$TO,\"group_by\":\"path\",\"limit\":10,\"order_by\":\"visitors\"}" \
    "top10_pv_all|{\"site\":\"site-a\",\"from\":$ALLF,\"to\":$TO,\"group_by\":\"path\",\"limit\":10}" \
    "top10_visitors_all|{\"site\":\"site-a\",\"from\":$ALLF,\"to\":$TO,\"group_by\":\"path\",\"limit\":10,\"order_by\":\"visitors\"}" \
    "nolimit_all|{\"site\":\"site-a\",\"from\":$ALLF,\"to\":$TO,\"group_by\":\"path\"}" ; do
    name=${spec%%|*}; q=${spec#*|}
    /usr/bin/time -v -o $R/t $b query -json "$q" $d > $R/$e-$name.out 2>&1
    echo "$e $name peak $(awk '/Maximum resident/{printf "%.0f",$NF/1024}' $R/t) MiB, $(awk '/Elapsed/{print $NF}' $R/t), lines $(wc -l < $R/$e-$name.out), md5 $(md5sum < $R/$e-$name.out | cut -c1-8)" | tee -a $OUT
  done
}
run v3 bin/hstore /tmp/runs/data/hc-v3
/usr/bin/time -v -o $R/t bin/hstore scrub /tmp/runs/data/hc-v3 > $R/scrub.out 2>&1; echo "v3 scrub $(cat $R/scrub.out) peak $(awk '/Maximum resident/{printf "%.0f",$NF/1024}' $R/t) MiB" | tee -a $OUT
run v2 /tmp/runs/v2hc/bin/hstore /tmp/runs/data/hc-v2
echo DONE | tee -a $OUT
