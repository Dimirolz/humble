# humble

Visitor statistics for a small blog, without cookies, running in your own Cloudflare account. The free plan is enough.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <img src="docs/dashboard-light.png" alt="The dashboard: visitors, page views, a chart by day, top pages and sources" width="820">
</picture>

*Invented numbers for an invented blog.*

I made this for my own blog and share it as is. There is no support and no roadmap. Forks are welcome.

## Install

You need [Node](https://nodejs.org) 22.19 or newer and a Cloudflare account. In your blog's folder:

```sh
npx humble-analytics init
```

It asks for your site's address, and then:

1. logs you in to Cloudflare in the browser (with `wrangler`, Cloudflare's own tool);
2. uploads one Worker, named `humble`, to your account. If your domain is on that account, the dashboard gets the
   address `https://your-blog/_a/`; if not, it gets a `workers.dev` address;
3. makes your keys and keeps them in `.humble/keys.json`, a folder that git ignores;
4. offers to add one `<script>` line to your page layout, or prints the line for you to paste;
5. connects Claude Code if you have it (`--agent none` skips this);
6. waits for the first visit. Publish your blog with the new line, open a page, and it says so.

If the account already has a Worker named `humble` from somewhere else, the installer stops and lets you choose.

To look around first without a Cloudflare account, run `npx humble-analytics init --local`. Everything then stays on
your computer. `npx humble-analytics stop` stops it. A later `npx humble-analytics init --deploy` goes live, but starts
from zero: the trial's numbers are not moved.

If your web server publishes the blog's folder as it is, run the installer in the folder above it. Otherwise
`.humble/`, with your keys, would be public.

## Your dashboard

It is private. To open it:

```sh
npx humble-analytics link
```

This prints a link with your key in it. Open it once and the browser remembers the key. On another device, open
`/_a/` and paste the key into the form. Anyone who has the link can see everything, so don't share it.

To let everybody see the dashboard, run `npx humble-analytics init --public`. Visitors then see totals and lists, never
single visits. `npx humble-analytics init --public=false` makes it private again.

One install can count several sites: `npx humble-analytics add-site other-blog.com`.

## Ask an agent

There is an MCP server at `/_a/api/mcp`, so you can ask "how did my blog do this week?". The installer connects Claude
Code. For Codex, Gemini CLI, VS Code, Cursor and others, `npx humble-analytics connect --print` prints the commands.

The agent gets its own key. It reads the totals and can leave private notes on the chart. It cannot see single visits,
publish anything or change settings. `npx humble-analytics token list` and `token revoke <id>` manage these keys.

An agent can also do the install. Point it at [agent/llms.txt](agent/llms.txt).

## What it counts and stores

For each page view: the time, the page address (without its query, except `utm_*`), the page title, the referring
address, country and city, browser and system with their versions, and whether the screen is a phone, a tablet or a
desktop. Your pages can also send events of their own, such as `humble("signup", { plan: "free" })`, which are stored
with the properties you give them.

- **No cookies.** Nothing is saved in your readers' browsers.
- **No IP addresses.** The IP and the browser's full name are hashed with a random salt, and only the hash is stored.
  The salt changes every day at midnight UTC and is deleted about three days later. The same reader has a new hash
  every day, so nobody can be followed from one day to the next. It also means that someone who comes on three days counts as three
  visitors in a weekly total.
- **Bots** are left out of the numbers. The dashboard does not show them; an agent or the API can tell you how many were
  dropped.
- **AI agents** (ChatGPT's browser, automated Chrome and so on) are counted in a list of their own, never as readers.
- The data stays in your Cloudflare account. This project has no server and receives nothing.

Your own visits: click "Don't count this browser" at the bottom of the dashboard. If the dashboard is on `workers.dev`, it
shows a line to run in the browser's console on your blog instead.

I can't tell you whether your country's law asks for a notice on your site. The list above is what you would describe.

## Limits

- **Cloudflare's free plan allows 100,000 Worker requests a day** for your whole account. A page view takes one. By my
  estimate that is about 2.4 million page views a month if they come evenly, but I have not seen such a site: my own blog is
  small. Above the limit, views are not counted until midnight UTC. Your blog itself keeps working, because only `/_a/`
  goes through the Worker.
- **Storage:** the free plan gives 1 GB per site and 5 GB in total.
- **The counter of dropped bots is late on quiet sites.** It is saved together with the next real visit, so it can lag, and
  a few may be lost.
- **There is no backup outside Cloudflare.** If you delete the Worker, the numbers are gone. You can export: the
  dashboard saves its lists as CSV or JSON (up to 1,000 rows each), and `/_a/api/v1/export?day=2026-01-31` with your owner key returns one day's events.

## Update

```sh
npx humble-analytics@latest init
```

Run it in the same folder. Your numbers, keys and settings stay.

## Remove it completely

1. Delete the `<script>` line from your pages (`npx humble-analytics snippet` shows it).
2. Delete the Worker, and with it **all the numbers**: `npx wrangler delete -c .humble/worker/wrangler.jsonc`. Then look in the
   Cloudflare dashboard, under Workers & Pages, that `humble` is gone, and that your domain has no `/_a/*` route left.
3. Delete `humble.json` and the `.humble` folder.
4. If Claude Code was connected: `claude mcp remove humble --scope user`, and delete `~/.claude/skills/humble`.

After `init --local` there is nothing in Cloudflare: run `npx humble-analytics stop`, then steps 1, 3 and 4.

## Work on the code

```sh
git clone https://github.com/Dimirolz/humble-analytics && cd humble-analytics
npm ci
npm run build       # the dashboard and the tracker, into public/
npm test            # starts local Workers; needs no Cloudflare account
npm run typecheck
npm run pack        # the npm package, as cli/humble-analytics-<version>.tgz
node cli/humble.mjs init --local --dir /tmp/try     # run the installer from the checkout
```

`CHROME=/path/to/chrome npm test` also tests the sign-in form in a real browser. The Rust core is included as a built
`core/hbcore.wasm`, so you need Rust only to change it (`npm run build:core`, `npm run test:core`).

A map of the code is in [AGENTS.md](AGENTS.md), the installer's details in [docs/INSTALL.md](docs/INSTALL.md), and
the API in [docs/API.md](docs/API.md).

## Licence

MIT, see [LICENSE](LICENSE). Parts by others are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
