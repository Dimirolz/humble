#!/bin/sh
# Access-matrix test (v0.4.1): the production config (wrangler.jsonc, variant B, assets under /_a/) in wrangler
# dev, three runs: PUBLIC_DASHBOARD on (production), off, and on + TEST_MODE (the /api/test/* routes); then the
# v0.2 D1 mode (wrangler.d1.jsonc, local D1 + R2: the shared src/core/http.ts route on its own), public on. Each run
# posts a few events, forces a part with the owner token (so a real object key exists), then runs
# scripts/access-matrix.mjs: every route x {no token, wrong token, owner token} -> the expected status.
#   W=workdir [PORT=8797] sh scripts/access-test.sh
set -e
SPIKE=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-8797}
W=${W:?W=workdir}
mkdir -p "$W"; rm -rf "$W/spike"; mkdir -p "$W/spike"
(cd "$SPIKE" && tar cf - --exclude=node_modules --exclude=.wrangler --exclude=core/target --exclude=public . ) | (cd "$W/spike" && tar xf -)
ln -s "$SPIKE/node_modules" "$W/spike/node_modules"; ln -s "$SPIKE/dashboard-solid/node_modules" "$W/spike/dashboard-solid/node_modules"
cd "$W/spike"
node scripts/build-dashboard.mjs --prefix /_a >/dev/null
U=http://127.0.0.1:$PORT/_a
TOK=owner-token-$$
fail=0
run() { # name public testmode [config]
  rm -rf "$W/state"
  C=${4:-wrangler.jsonc}
  TM=""; [ "$3" = 1 ] && TM="--var TEST_MODE:1"
  [ "$C" = wrangler.jsonc ] || npx wrangler d1 migrations apply DB --local -c "$C" --persist-to "$W/state" > "$W/mig-$1.log" 2>&1
  setsid npx wrangler dev -c "$C" --local --port "$PORT" --ip 127.0.0.1 --persist-to "$W/state" \
    --var PUBLIC_DASHBOARD:$2 --var FLUSH_MS:100 --var DASHBOARD_TOKEN:$TOK $TM > "$W/dev-$1.log" 2>&1 < /dev/null &
  DEV=$!
  for i in $(seq 1 120); do curl -sf "$U/api/health" >/dev/null 2>&1 && break; sleep 1; done
  for i in 1 2 3 4 5; do
    curl -s -o /dev/null "$U/api/event" -H 'content-type: text/plain' -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' \
      -H "x-forwarded-for: 10.0.0.$i" --data "{\"d\":\"dimailin.com\",\"u\":\"https://dimailin.com/p$i\",\"s\":\"desktop\"}"
  done
  sleep 1
  curl -s -o /dev/null -X POST "$U/api/compact?site=dimailin.com&force=1" -H "authorization: Bearer $TOK"
  echo "== $1 (PUBLIC_DASHBOARD=$2 TEST_MODE=$3)"
  TM2=""; [ "$3" = 1 ] && TM2="--test-mode"; [ -n "$4" ] && TM2="$TM2 --no-agent"
  TOKEN=$TOK node scripts/access-matrix.mjs "$U" --public "$2" --site dimailin.com $TM2 || fail=1
  kill -- -$DEV 2>/dev/null || true; sleep 2
}
run public true 0
run private false 0
run public-test true 1
run d1-public true 0 wrangler.d1.jsonc
echo "access-test: $([ $fail = 0 ] && echo OK || echo FAIL)"
exit $fail
