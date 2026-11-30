# humble

Cookieless web analytics for your blog, running in **your own Cloudflare account** (Workers Free is enough, $0 when
idle). One install counts many sites. The dashboard lives at `https://<your-site>/_a/`. Access is a key, not a login.
Your agent gets an MCP server on the same Worker: it reads aggregates and may write private notes on your chart
(only its own; only you publish them).

## Install (one command)

```sh
npx humble init
```

It asks one thing (your site's hostname), then:
1. logs you in with wrangler's own Cloudflare login (a browser tab; skipped if you are logged in);
2. puts the dashboard on your site's own domain if that domain is on your Cloudflare account, else on `workers.dev`;
3. deploys the Worker and generates your keys (`.humble/keys.json`, never committed);
4. adds the one-line snippet to your layout (it finds the file with `</head>` and asks), or prints it;
5. prints your private dashboard link;
6. connects Claude Code (`claude mcp add`, annotate token: read + private notes) and installs a short skill;
7. waits until the first view is counted and tells you.

Re-running is safe. More sites: `npx humble add-site blog2.example.com`.

> Until humble is on npm: `npx --yes --package ./humble-0.5.0.tgz humble init` with the tarball from `node cli/pack.mjs`,
> or `node <checkout>/spikes/cf-serverless/cli/humble.mjs init` from a checkout (after `npm ci` there).

**Try it without a Cloudflare account:** `npx humble init --local` runs everything in `wrangler dev` on
`localhost:8787` (stop: `npx humble stop`).

## For agents (no questions)

```sh
npx humble init --site blog.example.com --yes --json [--patch src/layouts/Base.astro] [--tz Europe/Berlin] [--local]
npx humble wait --timeout 120 --json     # after the blog with the snippet is live and a page was opened
```

- One JSON object on stdout, progress on stderr. With `--json`, `init` does **not** wait for the first view (that is
  `wait`); pass `--wait S` to make it wait.
- Exit codes: 0 ok, 2 an argument is missing (the `error` has `code`, `message`, `hint`, `valid_values`), 3 a
  prerequisite is missing (`login_required`: the owner runs `npx wrangler login` once), 4 a step failed, 5 no first view in time.
- `--patch` repeats for plain-HTML sites (`--patch index.html --patch posts/a.html`). Without `--patch`, `--yes` patches nothing and the JSON carries the snippet to place yourself.
- `--tz` defaults to this machine's time zone. `--agent none` skips registering the MCP with Claude Code.
- `--local` is the no-account trial; its snippet points at localhost. `init --deploy` later moves the install to
  Cloudflare and replaces the snippet in the file it patched.

Full agent guide (fields, MCP, how to read the numbers): `llms.txt`, also served at `<base>/_a/llms.txt`.

## Commands

| command | does |
|---|---|
| `init` | install or update (flags: `--site --tz --name --route auto\|zone\|workers-dev --account --public --patch FILE --no-patch --agent auto\|claude\|none --wait S --no-wait --local --port --deploy --dry-run`) |
| `add-site <host>` | count one more site |
| `connect [--print]` | register the MCP (annotate token) with Claude Code; `--print` shows the commands for Codex, Gemini CLI, VS Code, Cursor and URL-only connectors |
| `wait [--timeout S]` | wait for the first view |
| `status`, `link`, `snippet [host] [--patch FILE]` | health, your private dashboard link, the snippet |
| `token list \| create [--name N] [--scope read\|annotate\|raw\|annotate,raw] \| revoke <id>` | keys for agents. Every token reads (aggregates, MCP); `annotate` also writes private notes on the chart, `raw` also opens the raw day files (`raw_export`); grants combine |
| `stop` | stop the local server (`--local`) |

Every command takes `--yes`, `--json` and `--dir PATH` (the install folder; default the current one).

## Files
- `humble.json`: the install (sites, time zone, routes). Safe to commit; your blog repo is a fine place for it.
- `.humble/`: `keys.json` (`owner`: the owner key; `read`: `{id, token}`, the agents' token, scope `annotate`), the generated
  Worker, logs, local data. Ignores itself (`.humble/.gitignore`).

The contract every platform follows (commands, config, keys, URLs, snippet, MCP, export): `docs/INSTALL-CONTRACT.md`.
