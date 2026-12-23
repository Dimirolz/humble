# humble-analytics

Cookieless web analytics for your blog, running in **your own Cloudflare account**. The free plan is enough, and one
install counts several sites. You get a private dashboard at `https://<your-site>/_a/` and an MCP server for your agent.

What it counts, what it stores, the limits and how to remove it: https://github.com/Dimirolz/humble-analytics

## Install

Needs Node 22.19 or newer and a Cloudflare account. Run it in your blog's folder:

```sh
npx humble-analytics init
```

It asks for your site's hostname, then:
1. logs you in with wrangler, Cloudflare's own tool (a browser tab; skipped if you are logged in);
2. puts the dashboard on your site's domain if that domain is on your Cloudflare account, else on `workers.dev`;
3. deploys the Worker and makes your keys (`.humble/keys.json`; the folder ignores itself in git);
4. offers to add the one-line snippet to the layout file with `</head>`, or prints it;
5. prints your private dashboard link;
6. connects Claude Code if it is installed (an MCP server and a short skill; `--agent none` skips this);
7. waits until the first view is counted.

Try it without a Cloudflare account: `npx humble-analytics init --local` runs everything on `localhost:8787`.

Update: `npx humble-analytics@latest init` in the same folder. Data, keys and settings stay.

## For agents (no questions)

```sh
npx --yes humble-analytics init --site blog.example.com --yes --json [--patch src/layouts/Base.astro] [--tz Europe/Berlin] [--local]
npx --yes humble-analytics wait --timeout 120 --json     # after the blog with the snippet is live and a page was opened
```

- One JSON object on stdout, progress on stderr. With `--json`, `init` does not wait for the first view (that is `wait`).
- Exit codes: 0 ok, 2 an argument is missing (the `error` has `code`, `message`, `hint`, `valid_values`), 3 a
  prerequisite is missing (`login_required`: the owner runs `npx wrangler login` once), 4 a step failed, 5 no first view in time.
- `--patch` repeats for plain-HTML sites. Without it, `--yes` changes no file and the JSON carries the snippet.
- The JSON holds keys: do not log it.
- `--local` is the no-account trial; its snippet points at localhost. `init --deploy` later moves the install to
  Cloudflare and replaces the snippet in the file it patched. The trial's numbers stay on your machine.

The full guide for agents is `llms.txt`, served at `<base>/_a/llms.txt`.

## Commands

| command | does |
|---|---|
| `init` | install or update. If the account has a Worker with this name from somewhere else, it stops and lets you choose (flags: `--site --tz --name --route auto\|zone\|workers-dev --account --public --patch FILE --no-patch --agent auto\|claude\|none --wait S --no-wait --local --port --deploy --dry-run --replace`) |
| `add-site <host>` | count one more site |
| `link` | your private dashboard link (it holds the key) |
| `status`, `snippet [host] [--patch FILE]` | health, the snippet |
| `wait [--timeout S]` | wait for the first view |
| `connect [--print]` | register the MCP with Claude Code; `--print` shows the commands for Codex, Gemini CLI, VS Code, Cursor and URL-only connectors |
| `token list \| create [--name N] [--scope read\|annotate\|raw\|annotate,raw] \| revoke <id>` | keys for agents. Every token reads the totals; `annotate` also writes private notes on the chart, `raw` also opens the per-visit day files |
| `stop` | stop the local server (`--local`) |

Every command takes `--yes`, `--json` and `--dir PATH` (the install folder; default the current one).

## Files
- `humble.json`: the install (sites, time zone, routes). No secrets, safe to commit.
- `.humble/`: the keys, the generated Worker, logs, local data. Never publish it: if your web server serves this folder
  as it is, install from the folder above.

MIT. Third-party parts: `THIRD_PARTY_NOTICES.md`.
