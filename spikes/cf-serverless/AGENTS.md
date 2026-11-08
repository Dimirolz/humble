# AGENTS.md: humble serverless analytics (spikes/cf-serverless)

Cookieless blog analytics: a Rust->Wasm core (`core/`, prebuilt and committed as `core/hbcore.wasm`) with thin adapters.
You only need Rust to change the core; the Worker, dashboard and setup use the committed wasm.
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
- `core/`: Rust workspace. `hbcore/` is the no_std library (ingest: UA parse, bots, visitor id; day column blobs HBD1;
  rollups HBR2; query engine), `wasm/` has the `hb_*` exports, `cli/` is the native static frame CLI. Build with
  `npm run build:core` (= `cd core && ./build.sh`: Rust 1.99.1 via rust-toolchain.toml, wasm32 + wasm-opt -O3;
  it writes `core/hbcore.wasm` in place). Needs rustup and wasm-opt (falls back to `npx binaryen`).
- `src/core/`: platform-neutral TS (Storage interface, engine, HTTP handlers on Request/Response)
- `src/adapters/cloudflare/`: D1 (+R2) storage, worker entry; `migrations/`: D1 schema
- `dashboard/`: SPA (default view from Worker rollups; filtered views run the same Wasm in the browser)
- `tracker/script.js`: the tracker (~0.6 KB gz); `demo-blog/`: fake blog for the local proof
- `oracle/`: Go v3 reference + generator + differential (`cforacle`); `scripts/local-proof.sh`: end-to-end check
- `selfhost/`: Go + wazero static binary (in progress)

## Checks before committing
`npm run typecheck`, `cd core && ./build.sh test` (Rust unit tests), and for core/engine changes the differential
(README "Correctness") and `core/tests/mutants.py`. Headless Chrome is ~160 threads; one browser at a time.
