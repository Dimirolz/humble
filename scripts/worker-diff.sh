#!/bin/sh
# Worker + Chrome differential in DO mode (variant B by default) against the Go v3 oracle, from a frozen
# copy of the spike (wrangler dev hot-reloads, which would reset the DOs mid-run):
#   1. copy the spike to $W/spike, build the production layout (assets under /_a/), start wrangler dev with
#      test mode, 4 sites, small N/M (parts, merges, splits, seals, day rollups) and 4 KB chunks;
#   2. real HTTP ingest of $D/ev20k.jsonl (scripts/do-http.ts: 32 clients, owner compaction per day, the
#      last 2,500 events left in the DO WAL);
#   3. the Worker's /api/query (cforacle worker): every query set, rollups on/off;
#   4. headless Chrome (scripts/browser-diff.mjs): the thin dashboard (the DO computes; cold, then rows
#      from IndexedDB by etag), and the browser-compute build (browser.html: Store + Wasm, batched reads
#      and filter-set blocks, and the v0.3 path with --no-batch);
#   5. the API v1 (scripts/v1-http.mjs): vs Go v3, vs /api/query, etags, 400s; and in Chrome
#      (scripts/v1-browser.mjs): the Solid dashboard's adapter, cold, then warm from its etag cache.
#   6. (last) bot filtering v2 through the Worker (scripts/bots-http.mjs: UAs, no screen class, X-Test-ASN), named bot
#      counters and AI agents (v0.6).
#   D=dir O=cforacle W=workdir [VARIANT=B] [CHROME=bin] sh scripts/worker-diff.sh
set -e
SPIKE=$(cd "$(dirname "$0")/.." && pwd)
VARIANT=${VARIANT:-B}
PORT=${PORT:-8796}
CHROME=${CHROME:-$(ls -d ~/.agent-browser/browsers/chrome-*/chrome | sort -V | tail -1)}
OBJ=$([ "$VARIANT" = B ] && echo do || echo r2)
mkdir -p "$W"
rm -rf "$W/spike" "$W/state"
mkdir -p "$W/spike"
(cd "$SPIKE" && tar cf - --exclude=node_modules --exclude=.wrangler --exclude=core/target --exclude=public . ) | (cd "$W/spike" && tar xf -)
ln -s "$SPIKE/node_modules" "$W/spike/node_modules"; ln -s "$SPIKE/dashboard-solid/node_modules" "$W/spike/dashboard-solid/node_modules"
cd "$W/spike"
node scripts/build-dashboard.mjs --prefix /_a --with-browser >/dev/null
setsid npx wrangler dev -c wrangler.do.jsonc --local --port "$PORT" --ip 127.0.0.1 --persist-to "$W/state" \
  --var OBJECTS:$OBJ --var TEST_MODE:1 --var SITES:site-a,site-b,site-c,site-d --var TZ:UTC --var PUBLIC_DASHBOARD:false \
  --var PART_EVENTS:20 --var PART_AGE_MIN:15 --var MERGE_EVENTS:50 --var FLUSH_MS:100 --var DASHBOARD_TOKEN:test-token \
  > "$W/dev.log" 2>&1 < /dev/null &
DEV=$!
trap 'kill -- -$DEV 2>/dev/null || true' EXIT
U=http://127.0.0.1:$PORT/_a
for i in $(seq 1 120); do curl -sf "$U/api/config" -H "authorization: Bearer test-token" >/dev/null 2>&1 && break; sleep 1; done
echo "== ingest (variant $VARIANT)"
# v0.6: an AI agent's hit after every 7th event (scripts/do-http.ts --agents): Go never sees them, so every compare below
# stays at 0 diffs only if none of them reaches the human numbers; each must be answered class "agent"
r=$(node scripts/do-http.ts "$U" "$D/ev20k.jsonl" --tail 2500 --agents 7); echo "$r"
echo "$r" | python3 -c 'import json,sys; j=json.loads(sys.stdin.read().strip().splitlines()[-1]); sys.exit(0 if j["fails"]==0 and j["agents_sent"]>0 and j["agents_ok"]==j["agents_sent"] else 1)' || { echo "agents in ingest: FAIL"; AGENTFAIL=1; }
tails() { for s in site-a site-b site-c site-d; do printf '%s ' "$s $(curl -s "$U/api/bundle?site=$s&from=0&since=0&after=0" -H 'authorization: Bearer test-token' | python3 -c 'import json,sys; j=json.load(sys.stdin); print("tail", len(j["tail"]), "logPos", j["logPos"], end=";")')"; done; echo; }
echo "before queries: $(tails)"
fail=0
for spec in "q320 exp" "q320 exp -rollups=false" "qb400 expb" "qc expc" "qc expc -rollups=false" "qf expf" "qf expf -rollups=false" "qp expp"; do
  set -- $spec; q=$1; e=$2; shift 2
  $O worker -url "$U" -queries "$D/$q.json" -out "$W/w.json" "$@" 2>&1 | tail -1
  r=$($O compare "$D/$e.json" "$W/w.json" | tail -1); echo "worker $q $*: $r"
  echo "$r" | grep -q '"diffs":0' || fail=1
done
# the dashboard API v1: 400 cases in the Worker's TZ (UTC), expected from Go v3 through scripts/v1-ref.mjs,
# plus the same answers assembled from /api/query, etag `same` and 400s (scripts/v1-http.mjs)
node scripts/v1-ref.mjs gen "$W/qvw.json" "$W/qvw-core.json" 400 17 "$D/ev20k.jsonl" UTC >/dev/null
$O oracle -rows 20000 -queries "$W/qvw-core.json" -out "$W/qvw-core-exp.json" >/dev/null
node scripts/v1-ref.mjs expect "$W/qvw.json" "$W/qvw-core-exp.json" "$W/expvw.json"
r=$(node scripts/v1-http.mjs "$U" "$W/qvw.json" "$W/v1w.json" --query-check) || fail=1; echo "worker v1: $r"
r=$(node scripts/v1-ref.mjs compare "$W/qvw.json" "$W/expvw.json" "$W/v1w.json") || fail=1; echo "worker v1 vs Go v3: $r"
node scripts/v1-browser.mjs "$CHROME" "$U" "$W/qvw.json" "$W/v1b" || fail=1
for p in cold warm; do r=$(node scripts/v1-ref.mjs compare "$W/qvw.json" "$W/expvw.json" "$W/v1b.$p.json") || fail=1; echo "chrome v1 $p vs Go v3: $r"; done
for spec in "q320 exp" "q320 exp --no-rollups" "qb400 expb" "qc expc" "qf expf" "qp expp" "q320 exp --page browser.html" "qf expf --page browser.html" "qf expf --page browser.html --no-batch" "q320 exp --page browser.html --no-batch" "qp expp --page browser.html"; do
  set -- $spec; q=$1; e=$2; shift 2
  node scripts/browser-diff.mjs "$CHROME" "$U" "$D/$q.json" "$W/b" "$@" 2>&1 | grep '"pass"' | cut -c1-400
  for p in cold idb mem results; do
    r=$($O compare "$D/$e.json" "$W/b.$p.json" | tail -1); echo "chrome $q $* $p: $r"
    echo "$r" | grep -q '"diffs":0' || fail=1
  done
done
echo "after queries: $(tails)"
# v0.5 bot filtering through the Worker (X-Test-ASN for request.cf.asn): drops counted per reason, batched to the DO
NOWB=$(node -e 'let m=0; for (const l of require("fs").readFileSync(process.argv[1],"utf8").split("\n")) if (l) { const j=JSON.parse(l); if (JSON.parse(j.body).d==="site-d" && j.ts>m) m=j.ts; } console.log(m+120000000)' "$D/ev20k.jsonl")
r=$(node scripts/bots-http.mjs "$U" site-d "$NOWB") || fail=1; echo "bots: $r"
[ -n "$AGENTFAIL" ] && fail=1
[ $fail = 0 ] && echo "worker-diff: OK" || { echo "worker-diff: FAIL"; exit 1; }
