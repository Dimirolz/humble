#!/bin/sh
# Local end-to-end proof of v0.2 (no Cloudflare account): wrangler dev must be running on :8787 with the
# production vars (no TEST_MODE) and DASHBOARD_TOKEN=$TOKEN in .dev.vars; the demo blog is served on :4321.
# Build the assets BEFORE starting wrangler dev (it does not pick up new files in public/). v0.3 production
# layout (wrangler.jsonc, DO log; assets under /_a/; --with-browser adds the browser-compute build the
# filtered-view check compares with):
#   npm run build:prod -- --with-browser && node napkin/build.mjs --prefix /_a
# v0.4: the dashboard at /_a/ is the Solid one on the API v1 (checked against /api/query here);
# the filtered-view check below still runs the older measurement page (napkin.html: the DO and the browser build).
# v0.2 D1 mode (wrangler.d1.jsonc; assets at the root): PREFIX= sh scripts/local-proof.sh after
#   npm run build:dashboard && node napkin/build.mjs
# Drives headless Chrome (agent-browser) on desktop and phone viewports through the fake blog with
# referrers, UTMs, SPA navigations, back button and a custom event; checks bot filtering and the site
# allow-list; runs the cron and the compaction steps (part, seal, R2 object); prints what the API reports,
# loads the dashboard in headless Chrome (cold: the page + one POST /api/v1/overview; warm: etag `same`), checks
# the API v1 against /api/query, a filtered view both ways (the DO, and the browser-compute Store + Wasm),
# and takes a phone-width dashboard screenshot.
set -e
TOKEN=${TOKEN:-test-token}
W=http://127.0.0.1:8787
P=${PREFIX-/_a}  # where the dashboard and the napkin page are served
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
RULES="--host-resolver-rules=MAP *.test 127.0.0.1"
CHROME_UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML like Gecko) Chrome/142.0.0.0 Safari/537.36"
FIREFOX_UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0"
# v0.6: an automated Chrome is an AI agent unless it hides navigator.webdriver; the readers here hide
# it (AutomationControlled off), and the blog is plain http, so Chrome has no userAgentData to give the UA away
HUMAN="--disable-blink-features=AutomationControlled"
printf '{"args":"--no-sandbox,%s,%s,--user-agent=%s"}' "$RULES" "$HUMAN" "$CHROME_UA" > $TMP/chrome.json
printf '{"args":"--no-sandbox,%s,%s,--user-agent=%s"}' "$RULES" "$HUMAN" "$FIREFOX_UA" > $TMP/firefox.json
printf '{"args":"--no-sandbox,%s"}' "$RULES" > $TMP/plain.json
# One Chrome at a time: a headless Chrome is ~160 threads, and small containers cap pids (512 here).
ab() { s=$1; shift; timeout 60 agent-browser --session "$s" --config "$TMP/$s.json" "$@" >/dev/null; }
budget() {
  f=/sys/fs/cgroup/pids.current; m=/sys/fs/cgroup/pids.max
  if [ -r $f ] && [ "$(cat $m)" != max ] && [ $(( $(cat $m) - $(cat $f) )) -lt 220 ]; then
    echo "not enough pids for Chrome: $(cat $f)/$(cat $m)"; exit 1; fi
}
done_s() { timeout 30 agent-browser --session "$1" close >/dev/null 2>&1 || true; sleep 2; }
pause() { sleep 1.5; }

budget
echo "== desktop Chrome: newsletter link with UTMs, SPA navigation, custom event, back button"
ab chrome open http://news.test:4321/news.html; ab chrome click "#utm"; pause
ab chrome click "#p1"; pause; ab chrome click "#sub"; pause; ab chrome click "#p2"; pause
ab chrome back; pause
echo "== desktop Chrome again: plain link from news.test"
ab chrome open http://news.test:4321/news.html; ab chrome click "#plain"; pause
echo "== desktop Chrome: a file link and an outbound link (data-files, data-outbound: links.js)"
ab chrome open http://blog.test:4321/posts/first.html; pause; ab chrome click "#pdf"; pause
ab chrome open http://blog.test:4321/posts/first.html; pause; ab chrome click "#out"; pause
done_s chrome; budget
echo "== phone (iPhone 14 emulation): direct visit with utm_source=mastodon, two SPA navigations"
CHROME=${CHROME:-$(ls -d ~/.agent-browser/browsers/chrome-*/chrome | sort -V | tail -1)}
# agent-browser drops device emulation on every `open`, so the phone runs through a tiny CDP driver
CDP_ARGS="$HUMAN" node scripts/cdp-phone.mjs "$CHROME" '[["goto","http://blog.test:4321/?utm_source=mastodon"],["eval","innerWidth"],["click","#p2"],["click","#home"]]'
budget
echo "== desktop Firefox: direct visit"
ab firefox open http://blog.test:4321/; pause
done_s firefox; budget
echo "== headless Chrome as it comes (HeadlessChrome UA, navigator.webdriver): an AI agent (headlesschrome), not a view"
ab plain open http://blog.test:4321/posts/second.html; pause
done_s plain

echo "== direct POSTs: bot UAs, no screen class (not sent by the script), unknown site, then a good event (URL hygiene, a title)"
post() { curl -s -X POST $W/api/event -H "user-agent: $1" --data "$2"; echo; }
post "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" '{"d":"dimailin.com","u":"https://dimailin.com/","s":"desktop"}'
post "curl/8.5.0" '{"d":"dimailin.com","u":"https://dimailin.com/","s":"desktop"}'
post "$CHROME_UA" '{"d":"dimailin.com","u":"https://dimailin.com/"}'
post "$CHROME_UA" '{"d":"someone-else.com","u":"https://someone-else.com/","s":"desktop"}'
post "$FIREFOX_UA" '{"d":"dimailin.com","u":"https://DIMAILIN.com/posts/second.html/?fbclid=x#top","s":"mobile","t":"Second post"}'

echo "== realtime before compaction (from the D1 log tail)"
curl -s "$W/api/realtime?site=dimailin.com" -H "authorization: Bearer $TOKEN"; echo
echo "== cron (one step per minute) via --test-scheduled: the first tick cuts a part (T=15 min since the last part)"
curl -s "$W/cdn-cgi/handler/scheduled?cron=*+*+*+*+*" >/dev/null; sleep 1
curl -s "$W/api/manifest" -H "authorization: Bearer $TOKEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);console.log("segments:",(m.days??[]).reduce((a,r)=>a+r.segs.length,0))})'
echo "== owner-forced steps (POST /api/compact?force=1): cut the part now, then the cron's steps"
curl -s -X POST "$W/api/compact?force=1&steps=20" -H "authorization: Bearer $TOKEN"; echo
curl -s "$W/api/manifest" -H "authorization: Bearer $TOKEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);for(const r of m.days??[])console.log(r.site,r.day,r.segs.map(g=>`${g.k} n=${g.n} sealed=${!!g.sealed} chunks=${g.offs.length-1}`).join("; "))})'
echo "== realtime after compaction (today's part from R2)"
curl -s "$W/api/realtime?site=dimailin.com" -H "authorization: Bearer $TOKEN"; echo
echo "== totals and top lists, today in the site time zone"
NOW=$(date +%s)000000
curl -s -X POST $W/api/query -H "authorization: Bearer $TOKEN" --data "{\"queries\":[
 {\"id\":\"totals\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000))},
 {\"id\":\"path\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"path\",\"order_by\":\"pageviews\"},
 {\"id\":\"ref\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"ref_host\"},
 {\"id\":\"utm\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"utm_source\"},
 {\"id\":\"browser\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"browser\"},
 {\"id\":\"device\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"device\"},
 {\"id\":\"country\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"country\"},
 {\"id\":\"events\",\"site\":\"dimailin.com\",\"from\":$((NOW-86400000000)),\"to\":$((NOW+60000000)),\"group_by\":\"event_name\",\"order_by\":\"events\"}]}" \
 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const r of JSON.parse(s).results)console.log(r.id.padEnd(8),JSON.stringify(r.rows.map(x=>r.id==="totals"?{pv:x.pageviews,vis:x.visitors,ses:x.sessions,bounces:x.bounces,ev:x.events}:[x.key,x.pageviews,x.visitors,x.events])))})'

TODAY=$(TZ=$(curl -s "$W/api/config" -H "authorization: Bearer $TOKEN" | node -pe 'JSON.parse(require("fs").readFileSync(0)).tz') date +%F)
show() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.trim().split("\n")){const x=JSON.parse(l);const m=x.meter??{};console.log(x.phase.padEnd(5),x.error??"",JSON.stringify({pv:x.totals?.pageviews,vis:x.totals?.visitors,ses:x.totals?.sessions,ev:x.totals?.events,bytes:m.bytes,requests:m.requests,computed:m.computed,same:m.same,ranges:m.rangeRequests,fx:m.fxRequests}))}})'; }
echo "== the dashboard (Solid, API v1): cold = the page + one POST /api/v1/overview (config and realtime ride along); warm: etag same"
budget
node scripts/v04-measure.mjs "$CHROME" "$W$P" '[{"q":"p=today","net":"none","warm":1}]' 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.trim().split("\n")){const x=JSON.parse(l);console.log(x.phase.padEnd(5),x.error??"",JSON.stringify({drawn_ms:x.drawn_ms,held_ms:x.held_ms,bytes:x.bytes,requests:x.requests,urls:x.urls}))}})'
echo "== API v1 = /api/query (every period, a custom range, lists incl. channels and cities, realtime; the server's clock), 400s, sites, export"
node -e 'const now=Date.now()*1000, tz=process.argv[1], site="dimailin.com"; const c=[]; const d=new Date(Date.now()-86400e3*20).toISOString().slice(0,10), e=new Date(Date.now()-86400e3*2).toISOString().slice(0,10); for (const [k,b] of [["today",{period:"today"}],["yesterday",{period:"yesterday"}],["7d",{period:"7d"}],["30d",{period:"30d"}],["90d",{period:"90d"}],["12mo",{period:"12mo"}],["all",{period:"all"}],["custom",{period:"custom",from:d,to:e}]]) { c.push({id:"o"+k,site,tz,now,kind:"overview",body:{...b,filters:[]}}); c.push({id:"l"+k,site,tz,now,kind:"list",body:{...b,filters:[],dim:"path",limit:200,search:""}}); } for (const dim of ["channel","city","utm_medium","browser_version"]) c.push({id:"l"+dim,site,tz,now,kind:"list",body:{period:"30d",filters:[],dim,limit:200,search:""}}); c.push({id:"rt",site,tz,now,kind:"realtime",body:{}}); require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' \
  "$(curl -s "$W/api/v1/config" -H "authorization: Bearer $TOKEN" | node -pe 'JSON.parse(require("fs").readFileSync(0)).tz')" $TMP/v1cases.json
node scripts/v1-http.mjs "$W" $TMP/v1cases.json $TMP/v1out.json --token "$TOKEN" --query-check
echo "== a filtered view (path = /): computed in the DO, and in the browser (Store + Wasm: blocks from /api/fx)"
budget
node napkin/run.mjs "$CHROME" "$W$P" '[{"q":"path=do&days=7&end='"$TODAY"'&site=dimailin.com&f=path:/","net":"none","cpu":1,"warm":0}]' 1 | show
budget
node napkin/run.mjs "$CHROME" "$W$P" '[{"q":"path=browser&days=7&end='"$TODAY"'&site=dimailin.com&f=path:/","net":"none","cpu":1,"warm":0}]' 1 | show
echo "== v0.5: bot hits dropped today by reason (the overview's rider), page titles, outbound and download URLs"
curl -s -X POST "$W/api/v1/overview" -H "authorization: Bearer $TOKEN" --data '{"period":"today"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);console.log("dropped", JSON.stringify(o.dropped));console.log("agents", JSON.stringify({hits:o.agents?.hits,top:o.agents?.top?.map(r=>[r.key,r.hits])}));console.log("pages", JSON.stringify(o.lists.path.rows.map(r=>[r.key,r.title??null,r.visitors])))})'
for d in outbound download; do curl -s -X POST "$W/api/v1/list" -H "authorization: Bearer $TOKEN" --data "{\"period\":\"today\",\"dim\":\"$d\"}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(process.argv[1], JSON.stringify(JSON.parse(s).rows.map(r=>[r.key,r.events]))))' $d; done
echo "== phone-width dashboard screenshot -> docs/dashboard-phone.png"
budget
CDP_ARGS="$HUMAN" node scripts/cdp-phone.mjs "$CHROME" "[[\"goto\",\"$W$P/?p=7d#token=$TOKEN\"],[\"wait\",3000]]" "$PWD/docs/dashboard-phone.png"
rm -rf $TMP
