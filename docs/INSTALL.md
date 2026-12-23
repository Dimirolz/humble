# How an install works

The reference behind the README: what the installer does, the config file, the keys, the URLs and what an agent can
rely on. The code: `cli/humble.mjs` (installer), `src/core/mcp.ts` (MCP), `src/adapters/cloudflare/agent.ts` (keys),
`dashboard/src/parts/FirstRun.tsx` (the first-run screen).

## Quick start

There is no npm package yet: humble runs from a clone of its repository. This page assumes the clone is in
`~/humble-analytics`; use your own path if it is not.

- **Try it locally.** In your blog repo, outside the published files, run `node ~/humble-analytics/cli/humble.mjs init --local`.
  No Cloudflare account needed. Don't publish the local script. Stop with `node ~/humble-analytics/cli/humble.mjs stop`.
  Going live with `node ~/humble-analytics/cli/humble.mjs init --deploy` starts with **no visits**. Local data stays on your computer.
  The installer updates scripts it added. Replace any you added by hand before publishing.
- **Add a site.** Run `node ~/humble-analytics/cli/humble.mjs add-site other-blog.com` in the same folder.
- **Share the dashboard.** `node ~/humble-analytics/cli/humble.mjs init --public` opens totals, lists and public notes for
  **every site** in this install to everyone. Individual visits stay private. Use
  `node ~/humble-analytics/cli/humble.mjs init --public=false` to make it private again. Never share the owner link.
- **Manage agent keys.** Run `node ~/humble-analytics/cli/humble.mjs token list`, then `node ~/humble-analytics/cli/humble.mjs token revoke <id>`
  to disable one. Keep the output of `connect --print` and `init --json` private. Both include secrets.

## Update

```sh
cd ~/humble-analytics && git pull && npm ci && npm run build
cd ~/my-blog && node ~/humble-analytics/cli/humble.mjs init
```

Run `init` in the folder of the install. Your numbers, keys and settings stay.

## Remove it completely

**There is no backup outside Cloudflare.** [Export first](#8-data-export-format) if you want to keep your numbers.

1. Delete the `<script>` line from your pages (`node ~/humble-analytics/cli/humble.mjs snippet` shows it).
2. Delete the Worker, and with it **all the numbers of every site**: `npx wrangler delete -c .humble/worker/wrangler.jsonc`.
   Then look in the Cloudflare dashboard that the Worker and its `/_a/*` routes are gone.
3. Delete `humble.json`, the `.humble` folder and `~/humble-analytics`.
4. If Claude Code was connected: `claude mcp remove humble --scope user`, and delete `~/.claude/skills/humble`.

After `init --local` there is nothing in Cloudflare: run `node ~/humble-analytics/cli/humble.mjs stop`, then steps 1, 3 and 4.

## Shape
- humble runs in the **owner's own account**. There are no user accounts and no humble-hosted service.
- **One install counts many sites.** The sites share one Worker, one owner key and one MCP endpoint.
- The **dashboard lives at `<site>/_a/`**, same origin as the blog. When the blog's domain is
  not a zone on the Cloudflare account, it is at `<install-host>/_a/?site=<site>` instead (`<name>.<account>.workers.dev`).
- **Access is a key, not a login.** There are no passwords, sessions or cookies.

## 1. Commands
```
node ~/humble-analytics/cli/humble.mjs <command>      run it in the folder of the install

init                     install or update; asks only for the site's hostname
add-site <host>          one more site in the same install
connect [--print]        register the MCP with the user's agent, annotate token (or print the commands)
wait [--timeout S]       until the first view is counted
status | link | snippet [host] [--patch FILE]... | token list|create|revoke <id> | stop
```
- **Same flags everywhere:** `--yes` (no questions), `--json` (one JSON object on stdout, progress on stderr),
  `--dir PATH`. For init: `--site`, `--tz` (default: the machine's zone), `--patch FILE` (repeatable: one per page of a plain-HTML site), `--no-patch`,
  `--agent auto|claude|none`, `--wait S` / `--no-wait`, `--local` (a trial on localhost), `--deploy` (local trial to live), `--name`, `--replace`.
  Snippet opt-ins for `init`, `add-site` and `snippet`: `--outbound`, `--files` (and `--no-outbound`, `--no-files`).
- **Exit codes:** 0 ok; 2 an argument or answer is missing; 3 a prerequisite is missing (login); 4 a step failed;
  5 no first view in time. Errors are `{code, message, hint, valid_values?}` in the JSON's `error`.
- **Somebody else's Worker is not touched.** Before the first upload from a folder, `init` asks Cloudflare whether the
  account has a Worker with this name (`wrangler deployments list`). If it has: `worker_exists` (exit 2), nothing is
  uploaded; choose `--name`, the earlier install's folder, or `--replace`. In a terminal it asks, and the default is no;
  `--yes` does not mean replace. If the answer is unclear: `worker_check_failed` (exit 4), nothing is uploaded.
  "This folder" means `.humble/` with the owner key: a clone of the blog's repo without it counts as another folder.
  `--local` and `--dry-run` need no account and do not check; `--dry-run` only builds and leaves `humble.json` alone.
- **Idempotent:** every command can be re-run. Keys, the agent token and the patched file are kept. A re-run
  upgrades the deployed code and re-applies the config.
- What `init` runs underneath: `wrangler login` (wrangler's own OAuth in the browser, or
  `CLOUDFLARE_API_TOKEN`), a zone lookup (Zone:Read), `wrangler deploy --secrets-file`.
- The route is chosen by itself: a zone route `<site>/_a/*` when the domain is a
  zone on the account, else workers.dev (`--route` overrides it).

## 2. Config file
`humble.json`, in the folder the install was made from (the blog repo is fine), with no secrets, safe to commit:
```json
{ "version": 1, "platform": "cloudflare", "name": "humble", "tz": "Europe/Berlin", "public": false, "mode": "deploy",
  "sites": [{ "site": "blog.example.com", "route": "zone", "zone": "example.com", "patched_file": "src/layouts/Base.astro", "outbound": true }],
  "cloudflare": { "account_id": "…", "workers_dev": "https://humble.acct.workers.dev" } }
```
- Keys: `version`, `platform`, `name`, `tz` (IANA; all days are local days in it), `public` (dashboard
  readable without a key), `sites[].site`, `sites[].patched_file` (and `sites[].patched_files` when several files were patched; `--deploy` re-patches them all), `sites[].outbound` / `sites[].files` (the snippet's
  opt-ins). The order of `sites` is the dashboard switcher's order; the first is the default.
- `sites[].route` (`zone` or `workers-dev`) and `cloudflare: {account_id, workers_dev}` are filled in by the installer.
- `.humble/` holds what must not be committed and ignores itself: `keys.json` (mode 600), `workers.json` (the Workers
  deployed from here), the generated deploy folder, logs and the local trial's data.

## 3. Keys
| key | form | can | where |
|---|---|---|---|
| owner key | `hb_owner_<32 base64url>` | everything: dashboard, tokens, admin endpoints | `.humble/keys.json` `owner`; stored on Cloudflare as the secret `DASHBOARD_TOKEN` |
| read token | `hb_ro_<id8>_<32 alnum>` | the dashboard API v1 aggregates (config, sites, overview, list, realtime) and the MCP tools, read-only; no raw data (not `export`), no admin | `node ~/humble-analytics/cli/humble.mjs token create` (`--scope read` is the default there); any number, each revocable |
| annotate token | `hb_an_<id8>_<32 alnum>` (scope `annotate`) | a read token that also writes annotations: `private` only, and changes only its own | **the installer's agent token** (`.humble/keys.json` `read`, named `agent`); more with `node ~/humble-analytics/cli/humble.mjs token create --scope annotate --name <agent>`; the name labels its notes |
| raw token | `hb_ro_<id8>_<32 alnum>` (scope `raw`) | what a read token can, plus the raw day files `api/v1/raw/…` and the MCP `raw_export` (per-visit rows: the owner grants it) | `node ~/humble-analytics/cli/humble.mjs token create --scope raw`; not in `keys.json`; made on demand, revocable |
| annotate + raw | `hb_an_<id8>_<32 alnum>` (scope `annotate,raw`) | both grants | `node ~/humble-analytics/cli/humble.mjs token create --scope annotate,raw` |

Token scopes (src/core/scopes.ts): every token reads; `annotate` and `raw` are grants on top of read, given only by
the owner key, and they combine. The scope is stored on the server (`tokens.scope`: `read`, `annotate`, `raw`,
`annotate,raw`); the prefix is a hint (`hb_an_` = may write). The installer's agent token is `annotate`
(`AGENT_SCOPE` in cli/humble.mjs; set to `"read"` for an aggregates-only agent; a re-run rotates a live token whose
scope differs). The keys.json field and the init JSON field keep the name `read` / `mcp.read_token`. Only the owner key manages tokens, publishes notes, edits others' notes, and reads
`/api/v1/export` and `/api/query`.

- Read tokens are stored as SHA-256 hashes, created through `POST /_a/api/tokens` (the token is shown once),
  listed through `GET` (ids, names, created, last_used, revoked; never the secret), and revoked through
  `DELETE /_a/api/tokens/<id>`. A revoked token stops working within 60 s on every instance (at once on the instance that revoked it).
- The hashes live in the SQLite of a dedicated Durable Object (`~install`).
- A key travels as `Authorization: Bearer <key>`, or as `?key=` for URL-only MCP clients, or in the dashboard
  link's `#token=` fragment (a fragment never reaches a server log; the dashboard moves it to localStorage).

## 4. URLs (`<base>` = `https://<site>/_a/`)
| URL | what | auth |
|---|---|---|
| `<base>` | the dashboard (`?site=` picks a site; default: the site whose domain it is on, else the first) | owner key or read token (none if `public`) |
| `<base>script.js` | the tracker (825 bytes gzipped) | none |
| `<base>links.js` | outbound/download clicks, loaded by the tracker only with `data-outbound` / `data-files` (0.5 KB gz) | none |
| `<base>api/event` | ingest (POST from the tracker) | none |
| `<base>api/v1/config\|sites\|overview\|list\|realtime` | the dashboard API, aggregates only (docs/API.md) | owner or any token (none if `public`) |
| `<base>api/v1/export?day=` | one local day's raw events, NDJSON (section 8) | owner only, also when `public` |
| `<base>api/v1/annotations[/<id>]` | timeline notes: GET list; POST/PATCH/DELETE (docs/API.md "Annotations") | GET: any key (none if `public`: public notes); writes: owner or the annotate scope |
| `<base>api/v1/raw/<site>/<YYYY-MM-DD>.parquet\|.ndjson.gz\|.ndjson` | one local day's events with visit ids and channels, for DuckDB/pandas (`humble-raw/1`; HEAD and Range work) | owner or the raw scope, also when `public` |
| `<base>api/mcp` | MCP (section 7) | any token or owner for tools (`annotate` needs the annotate scope, `raw_export` the raw scope); none for initialize / tools/list |
| `<base>api/auth` | `{role, sites, tz}` for the key sent | the key |
| `<base>api/tokens[/<id>]` | tokens (`{name?, scope?}`) | owner |
| `<base>api/health` | liveness | none |
| `<base>llms.txt`, `<base>skill.md` | the guide for users' agents, the agent skill | none (static) |

## 5. Snippet
```html
<script defer src="/_a/script.js" data-site="blog.example.com"></script>
```
- One line before `</head>` on every page. `src` is root-relative when the dashboard shares the blog's domain,
  else absolute (`https://humble.acct.workers.dev/_a/script.js`).
- `data-site` is the hostname as configured. Optional attributes: `data-dnt` (respect DNT/GPC), `data-api`,
  `data-allow-local` (count localhost; only the local trial's snippet carries it), `data-outbound` (clicks on links
  to other hosts, event "Outbound Link: Click" `{url}`), `data-files` (downloads of pdf/zip/…, event "File Download"
  `{url}`). The two opt-ins cost one request per counted click; the installer adds them with `--outbound` / `--files`.
- A browser can opt out of being counted: `localStorage.humble_ignore = 1` on the site's origin (the dashboard's
  "Don't count this browser" sets it when it is served from the site's own domain).
- `init --patch FILE` (or interactively, the best `</head>` file found) inserts it. A re-run reports `present`,
  or replaces an older humble line for the same site (`updated`, e.g. after moving from the local trial to live).

## 6. First-run screen
A dashboard whose site has never logged a view (the overview's `config.no_data_yet`; no filters set) shows, in the
place of the usual empty banner (which stays for a quiet period of a site that has had views):
- the snippet for this site with a **Copy** button;
- "**Waiting for the first view…**". It polls realtime every 5 s while visible (every 30 s after 15 min) and flips
  to "**First view counted** /path" when the first view arrives. The header's "reading now" changes in the same
  frame, and 1.5 s later the normal overview replaces the block;
- "**Connect your agent**": `node ~/humble-analytics/cli/humble.mjs connect`, the MCP URL, and the `llms.txt` link.
- When this browser is set not to be counted (the footer's "Don't count this browser"), the block says so and offers
  "Count it again", since the owner's own visit would never arrive.
- With several sites, the header's site switcher picks the site; each site that has never logged a view shows its own
  first-run block (`add-site` then opening its dashboard is the same flow as the first site).
The installer prints the same three things and then waits for the first view itself (interactive mode).

## 7. How an agent connects
- **MCP**, streamable HTTP, stateless, answers are JSON (no SSE, no session id): `POST <base>api/mcp`.
- Tools: `annotations` (list) and `annotate` (create/update/delete; an annotate token or the owner key; the notes are
  private and marked as an agent's on the chart). Read-only: `sites`, `overview` (always with the previous period and the change, top channels, `bots_dropped`),
  `list` (every list dim incl. `channel`, UTM fields, `city`, versions, `host`, `outbound`, `download`; `channel` for one
  channel's parts), `realtime`, `export_day`. Ranges: `period` today|yesterday|7d|30d|90d|12mo|all, or `from`/`to`
  local dates, plus `granularity`. Answers are small named JSON (no positional arrays, lists capped at 10 by default). Every answer
  names `site` and `tz`, and the dates are resolved into local `from`/`to`. Tool errors are `isError` results with
  `{code, message, hint, valid_values}`. `initialize`, `tools/list` and `ping` never touch storage.
- `init`/`connect` register it with Claude Code (`claude mcp add --transport http --scope user humble <url>
  --header "Authorization: Bearer <agent token>"`) and install the skill (`~/.claude/skills/humble/SKILL.md`).
  For other agents, `connect --print` prints the commands for Codex (`codex mcp add … --bearer-token-env-var`),
  Gemini CLI (`gemini mcp add --transport http … --header`), VS Code (`code --add-mcp {…}`), Cursor
  (`~/.cursor/mcp.json`), and the URL form `…/api/mcp?key=<agent token>` for claude.ai / ChatGPT connectors.
- An agent that installs humble follows `llms.txt` (`<base>llms.txt`; `agent/llms.txt` in the repo). The skill
  (`agent/skill/SKILL.md`) gives the reading rules: compare before concluding, the small-numbers caveat, per-day
  visitors, bots.

## 8. Data export format
- **One day, aggregated** (MCP `export_day`; format `humble-day/1`):
  `{format, site, tz, date, from, to, complete, totals{visitors,pageviews,sessions,bounce_rate_pct,avg_visit_s,events},
  hours[24]{hour,visitors,pageviews}, lists{<dim>: [{key,visitors,pageviews,events}]}, distinct_keys{<dim>: n}, truncated}`.
  `lists` has every filterable dim: path, entry_page, exit_page, ref_host, utm_source, country, browser, os, device,
  event_name, host, utm_medium, utm_campaign, utm_term, utm_content, city, browser_version, os_version.
  `from`/`to` are local times with the UTC offset; `complete` is false for today.
- **One day, raw** (`GET <base>api/v1/export?day=YYYY-MM-DD[&site=]`, owner key only; `src/core/export.ts`): NDJSON,
  one event per line, in time order, decoded from the stored records. Fields: `t` (UTC ISO time), `ts` (µs since the
  epoch), `type` (`pageview`|`event`), `visitor` (the day's visitor hash, hex, which rotates daily; not a person id),
  then the non-empty ones of `path`, `host`, `ref_host`, `ref_path`, `country`, `city`, `os`, `os_version`, `browser`,
  `browser_version`, `device`, `utm_medium`, `utm_source`, `utm_campaign`, `utm_content`, `utm_term`, `event_name`,
  `props` (a JSON string). Page titles are not in it (they are a side table, see the API).
