# AGENTS.md: humble serverless analytics (spikes/cf-serverless)

Cookieless blog analytics: a Zig->Wasm core (`core/`, prebuilt `core/hbcore.wasm`) with thin adapters.
Cloudflare (Workers + D1) is the main one: `src/adapters/cloudflare/`.

## Local run (no Cloudflare account; non-interactive)
```sh
npm ci
npm run setup -- --target cloudflare --yes          # JSON on stdout; exit 0 ok, 2 bad args, 3 missing prereq, 4 step failed
npm run dev                                         # wrangler dev --local on :8787 (local D1, cron via /cdn-cgi/handler/scheduled)
```
The setup JSON has `token`, the `dashboard` URL and a `tracker` tag. It is idempotent (re-running keeps
the token). `--test-mode --local-sites ""` enables X-Test-* headers and /api/test/bulk for the differential.
Check: `curl -s -X POST localhost:8787/api/event -H 'user-agent: Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Safari/537.36' --data '{"d":"dimailin.com","u":"https://dimailin.com/"}'`
returns `{"ok":true}`; `curl -s -H "authorization: Bearer $TOKEN" "localhost:8787/api/realtime?site=dimailin.com"` counts it.

## Deploy
Only on the owner's explicit request, with their credentials: DEPLOY.md. Never create accounts or
store tokens.

## Layout
- `core/src/*.zig`: ingest (UA parse, bots, visitor id), day column blobs (HBD1), rollups (HBR2), query engine; `cd core && zig build` (Zig 0.17.1)
- `src/core/`: platform-neutral TS (Storage interface, engine, HTTP handlers on Request/Response)
- `src/adapters/cloudflare/`: D1 (+R2) storage, worker entry; `migrations/`: D1 schema
- `dashboard/`: SPA (default view from Worker rollups; filtered views run the same Wasm in the browser)
- `tracker/script.js`: the tracker (~0.6 KB gz); `demo-blog/`: fake blog for the local proof
- `oracle/`: Go v3 reference + generator + differential (`cforacle`); `scripts/local-proof.sh`: end-to-end check
- `selfhost/`: Go + wazero static binary (in progress)

## Checks before committing
`npm run typecheck`, `cd core && zig build test`, and for core/engine changes the differential
(README "Correctness"). Headless Chrome is ~160 threads; containers cap pids at 512, so run one browser at a time.
