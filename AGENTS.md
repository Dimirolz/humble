# Map of the code

Cookieless blog analytics: one Cloudflare Worker, one SQLite-backed Durable Object (DO) per site, a Rust core compiled to
Wasm, a SolidJS dashboard, a small tracker and an installer.

**Installing it for someone?** You don't need this repo: follow `agent/llms.txt`.

## How a view travels
1. `tracker/script.js` sends the page address, referrer, screen class and title to `/_a/api/event`.
2. The Worker (`src/adapters/cloudflare/do.ts`) sorts it: AI agent (`src/core/traffic.ts`), bot (rules in the core, plus
   cloud networks in `bots.ts`) or person. Bots end here and are only counted.
3. The site's DO (`src/adapters/do/sitelog.ts`) stores it: a group commit into the log (`storage.ts`), at most one row
   written per second. The reply is sent after the write.
4. The DO's alarm turns the log into compressed columnar segments, one bounded step at a time (`src/core/engine.ts`).
5. The dashboard and MCP ask the DO. `src/core/v1.ts` plans the queries, `src/core/serve.ts` runs them through the core.

## Folders
- `src/core/`: logic without Cloudflare types. `v1.ts` dashboard API, `engine.ts` compaction and reads, `fx.ts` filtered
  views, `channels.ts` the one referrer-to-channel table, `notes.ts` chart notes, `mcp.ts` + `agentq.ts` the MCP tools,
  `raw.ts` + `export.ts` raw files, `scopes.ts` what each key may do, `http.ts` the access rule.
- `src/adapters/cloudflare/`: `worker.ts` entry and `Env`, `do.ts` routes and the DO class, `agent.ts` keys and MCP, `notes.ts`.
- `src/adapters/do/`: the DO's logic and tables. It does not import workerd, so the tests run it on `node:sqlite`.
  `tokens.ts`: key hashes, in the object named `~install` (a name starting with `~` is never a site).
- `core/`: the Rust core, see `core/README.md`. The built `core/hbcore.wasm` is committed.
- `dashboard/`: SolidJS, built by vite into one `index.html`. All requests go through `src/data/adapter.ts`.
- `server/`: the same product as one Linux program for a VPS (`docs/VPS.md`): Rust, plain files, no JS. `src/` ports
  `src/core/` and `src/adapters/`, links `core/hbcore` and embeds the built dashboard and tracker. A change in the
  TypeScript behaviour needs the same change there; `server/test/diff.mjs` finds what was forgotten.
- `cli/`: the installer (`humble.mjs`) and `pack.mjs`, which copies the runtime next to it and packs the npm package.
- `agent/`: `llms.txt` and the skill for users' agents. The build serves them under `/_a/`.
- `docs/`: `INSTALL.md` (installer, update, removal, config, keys, URLs), `DATA.md` (what is stored, the limits), `API.md` (the dashboard API).

## Checks
Use Node 22.19 or newer. From a fresh clone run `npm ci`. The built core is included, so Rust is needed only to
change it. `npm run pack` produces `cli/humble-analytics-<version>.tgz`. To try the installer from a checkout
run `node cli/humble.mjs init --local --dir /tmp/try`.

`npm run build` first, then `npm run typecheck` and `npm test`. `node test/test.mjs <suite>` runs one suite;
`CHROME=/path/to/chrome` adds `key-form`. After a change in `core/`: `npm run test:core`, `npm run build:core`, `npm test`.

For `server/`: `npm run build && node server/gen.mjs`, then in `server/` `cargo test` and `cargo build`, then
`node server/test/suites.mjs` (the HTTP suites above against it), `node server/test/diff.mjs` (its answers against the
Worker's), `node server/test/kill9.mjs`. After a change in its storage also `crash.mjs` (see its first lines).

## Things that bite
- Malformed requests must answer 400, never 500 (`BadRequest`, `clientError` in `src/core/http.ts`).
- A new API route needs a key unless it is in `PUBLIC_PATHS`. Add it to `test/access-matrix.mjs`. A public dashboard must never
  expose single events.
- `src/core/agentlist.ts` and `src/vendor/parquet-writer.js` are generated (`scripts/agent-lists.mjs`,
  `scripts/vendor-parquet.mjs`). Don't edit them by hand.
- The Node tests strip types only: no parameter properties or enums in the files they import.
- `wrangler dev` reloads on every source edit, which resets the Durable Objects.
- An automated browser counts as an AI agent, not as a view. A test that needs a counted view starts Chrome with
  `--disable-blink-features=AutomationControlled` and a user agent that names the binary's own version.
- `claude mcp add --scope user` writes to `$CLAUDE_CONFIG_DIR`. Give tests a throwaway one, or pass `--agent none`.
- In a deployed install, never change a stored format, a table or the `~install` object without a way to read the old one.
