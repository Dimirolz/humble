# AGENTS.md: humble serverless analytics (spikes/cf-serverless)

Cookieless blog analytics: a Rust->Wasm core (`core/`, prebuilt and committed as `core/hbcore.wasm`) with thin adapters.
You only need Rust to change the core; the Worker, dashboard and setup use the committed wasm.
Cloudflare is the main one: `src/adapters/cloudflare/`. Production (v0.3, `wrangler.jsonc`) is the DO log, variant B:
one SQLite Durable Object per site, no D1/R2/cron; dashboard and tracker are static assets under `public/_a/` (`npm run build:prod`).
The v0.2 D1 mode (`wrangler.d1.jsonc`) is what `npm run setup` / `npm run dev` / DEPLOY.md use. Malformed or unknown-site API
requests return 400 (`BadRequest`/`clientError` in src/core/http.ts), never 500.

## Installing humble for a user (v0.5): `cli/`, not `npm run setup`
If you are an agent installing humble on someone's blog, follow `agent/llms.txt` (also `cli/README.md`): `npx humble-analytics init
--site <host> --yes --json [--patch FILE] [--local]`. The `npm run setup` flow below is the developers' v0.2 D1 path.
- `cli/humble.mjs`: the installer (init, add-site, connect, wait, status, link, snippet, token, stop); `cli/pack.mjs`
  builds `cli/humble-analytics-0.6.0.tgz` (runtime copied into `cli/runtime/`). Contract for every platform: `docs/INSTALL-CONTRACT.md`.
- The agent door: `src/core/mcp.ts` (platform-neutral MCP: tools sites/overview/list/realtime/export_day),
  `src/adapters/cloudflare/agent.ts` (`/_a/api/mcp`, `/_a/api/auth`, `/_a/api/tokens`; read-token check with a per-isolate
  cache), `src/adapters/do/tokens.ts` (token hashes in the DO named `~install`; `~` names are never sites).
  `agent/llms.txt` + `agent/skill/SKILL.md` are served as `/_a/llms.txt`, `/_a/skill.md`.
- Annotations (N4): rules `src/core/notes.ts`, table `src/adapters/do/notes.ts`, routes
  `src/adapters/cloudflare/notes.ts`, chart `dashboard-solid/src/parts/Notes.tsx`; check `node scripts/notes-test.mjs`
  against a fresh test-mode worker with PUBLIC_DASHBOARD=true (SITES a.test,b.test), `scripts/notes-mutants.py`.
- First run: `dashboard-solid/src/parts/FirstRun.tsx` (empty site: snippet, copy, live wait, connect your agent).
- Checks: `node scripts/agent-test.mjs http://127.0.0.1:PORT/_a test-token` against a fresh test-mode worker (SITES a.test,b.test,
  TZ Asia/Tbilisi, DASHBOARD_TOKEN test-token; it assumes empty state), `python3 -I scripts/agent-mutants.py WORKDIR [PORT]`;
  proofs in `cli/proof/` (run.py: pty install + asciicast; browser.mjs: first-run flip). Headless Chrome as it comes
  is an AI agent (v0.6: HeadlessChrome UA, navigator.webdriver): a proof that needs a counted view passes
  `--disable-blink-features=AutomationControlled` and a UA (and userAgentData brands) with the binary's own version. `claude mcp add --scope user` writes to
  `$CLAUDE_CONFIG_DIR` if set: give tests a throwaway one.
- The installer's agent token (scope `annotate` by default, `AGENT_SCOPE` in `cli/humble.mjs`): `node
  scripts/installer-test.mjs WORKDIR [PORT]` (the real CLI with --local; no worker needed) and
  `python3 -I scripts/installer-mutants.py WORKDIR [PORT]`.

- `npm test` (`scripts/test.mjs`): every suite that needs no Go oracle, each with its own local worker; `CHROME=…` adds the
  key form (`scripts/key-form-test.mjs`: no key, wrong key, owner link, revoked token, public dashboard).

## Local run (no Cloudflare account; non-interactive)
```sh
npm ci
npm run setup -- --target cloudflare --yes          # JSON on stdout; exit 0 ok, 2 bad args, 3 missing prereq, 4 step failed
npm run dev                                         # wrangler dev --local on :8787 (local D1 + R2; cron via /cdn-cgi/handler/scheduled)
```
The setup JSON has `token`, the `dashboard` URL and a `tracker` tag. It is idempotent (re-running keeps
the token). `--test-mode --local-sites ""` enables X-Test-* headers and /api/test/bulk for the differential.
Check: `curl -s -X POST localhost:8787/api/event -H 'user-agent: Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Safari/537.36' --data '{"d":"dimailin.com","u":"https://dimailin.com/","s":"desktop"}'`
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
- `src/adapters/do/` + `src/adapters/cloudflare/do.ts` + `wrangler.jsonc` (B) / `wrangler.do.jsonc` (A): the DO log mode (one SQLite
  Durable Object per site: group-commit WAL, manifest, salts, alarm compaction; objects in R2 (A) or in the
  object (B); `/api/migrate` from v0.2). Cost proof and durability: napkin/DO-LOG.md. Checks:
  `D=… O=cforacle sh scripts/do-matrix.sh` (Node differential + crash fuzz, both variants),
  `scripts/do-http.ts` (Worker ingest over HTTP), `scripts/do-load.ts` (virtual-time cost replay, needs
  `VIRTUAL_TIME=1`), `scripts/do-mutants.py`, `scripts/do-cost-table.py`. Filtered views: filter-set blocks
  (`core/hbcore/src/fx.rs`, `src/core/fx.ts`, `POST /api/fx` + `POST /api/read`; napkin/FILTERED.md);
  `scripts/worker-diff.sh` runs the Worker + Chrome differential from a frozen copy
- `src/adapters/cloudflare/`: D1 (log, manifest m_state/m_days, salts) + R2 (segments) storage, worker entry
  (per-minute cron = one compaction step; `/api/o/` Range reads via the Cache API); `migrations/`: D1 schema
- Queries in the DO (napkin/DOCOMPUTE.md): `src/core/serve.ts` (`serveQueries`: etags, `have` ->
  `{same}`, rt/meta in one request) runs in `SiteLog.query`; the Worker forwards `/api/query` and `/api/realtime`
  over RPC. Block cache: table `fxc` in `src/adapters/do/storage.ts` (evicted in `commit`, swept in `maintain`,
  ≤ FX_CACHE_PER_DAY puts a day). `scripts/do-diff.ts --fx do [--mid P --late N]` is its differential
- `dashboard-solid/`: the v0.4 dashboard (SolidJS, vite), the default Cloudflare build (inlined into
  `public/_a/index.html`). API v1: `src/core/v1.ts` (`SiteLog.v1`, routes in `src/adapters/cloudflare/do.ts`), contract
  `dashboard-solid/CONTRACT.md`; checks: `scripts/v1-ref.mjs` (reference) + `do-diff --v1`, `v1-http.mjs`, `v1-browser.mjs`,
  `dashboard-solid/bench/smoke.mjs --base URL --now µs`; measurement `scripts/v04-measure.mjs`; cutover `docs/CUTOVER-v04.md`
- v0.5: periods (today ... 12mo, all, custom `{from,to}`, week/month buckets), `GET /api/v1/sites`, lazy
  `list` dims (utm_*, city, *_version, host), channels (`src/core/channels.ts`: the ONE mapping table; do not copy it),
  export (`src/core/export.ts`, `GET /api/v1/export?day=` NDJSON, owner token only). README "v0.5 track"
- `dashboard/`: the v0.3 SPA (`--ui thin`). Its build (`scripts/build-dashboard.mjs`, Cloudflare): thin, no Wasm (`main.ts` +
  `remote.ts`: results by etag in IndexedDB). `--compute browser` (`main-browser.ts` + `local.ts` + `store.ts`, the
  normalized chunk cache running the Wasm in the browser) is kept for targets without a DO; `--with-browser`
  ships it as `browser.html` too (the differential uses it)
- `tracker/script.js`: the tracker (~0.6 KB gz); `demo-blog/`: fake blog for the local proof
- `oracle/`: Go v3 reference + generator + differential (`cforacle`); `scripts/local-proof.sh`: end-to-end check;
  `scripts/worker-load.ts`: event-clock replay into a test-mode Worker; `scripts/browser-diff.mjs`: Chrome differential
- `napkin/`: measurements (v0.1 README.md, v0.2 V02.md; `v02-steps.ts` = CPU per compaction step)
- `selfhost/`: Go + wazero static binary (in progress)

## Checks before committing
`npm run typecheck`, `cd core && ./build.sh test` (Rust unit tests), and for core/engine changes the differential
(README "Correctness": `scripts/core-diff.ts` incl. `--crash 0.05 --race`, then the Worker and Chrome) and
`core/tests/mutants.py`. After a core rebuild, restart `wrangler dev` (it can load a half-written wasm and crash).
wrangler dev hot-reloads on any source edit and that resets Durable Objects: run long DO jobs from a frozen copy
of the spike, and kill servers by pid, never `pkill -f` with a pattern your own shell command contains. Headless Chrome is ~160 threads; one browser at a time.
- AI agents (v0.6; rules and limits in `napkin/AGENTS.md`): `src/core/traffic.ts` (classifier),
  `src/core/agentlist.ts` (generated by `scripts/agent-lists.mjs` from AgentCake; never edit by hand; see
  `third_party/agentcake/README.md`), the DO side tables `agents`/`agent_v`. Checks: `node scripts/traffic-test.ts`,
  `node --experimental-transform-types scripts/agents-test.ts` (needs the flag: mcp.ts has parameter properties),
  `python3 -I scripts/agents-mutants.py WORKDIR`; through the Worker: bots-http.mjs and do-http.ts `--agents K` in
  worker-diff.sh.
