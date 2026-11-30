# Deploy humble v0.1 to Cloudflare (about 5 minutes, free plan)

> This guide is the **v0.2 D1 mode** (`wrangler.d1.jsonc`, `npm run deploy:d1`, `npm run setup`, `npm run dev`). Since v0.3 the
> default `wrangler.jsonc` is the DO log, variant B (no D1, no R2, no cron), which is what runs on dimailin.com.

Needs Node 20+ and a Cloudflare account. Nothing here was run by the spike: it was verified locally with
`wrangler dev` (local D1, cron via `--test-scheduled`) and `wrangler deploy --dry-run`.

1. Install: `cd spikes/cf-serverless && npm ci`
2. Log in: `npx wrangler login`
3. Create the database: `npx wrangler d1 create humble`. If it asks to add the binding to your config,
   answer **No**, then put the printed `database_id` (and your site and time zone) into wrangler.d1.jsonc:
   `npm run setup -- --target cloudflare --yes --d1-id <database_id> --sites dimailin.com --tz Asia/Tbilisi`
4. Apply migrations, build and deploy: `npm run deploy:d1`
   (= build `public/`, `wrangler d1 migrations apply DB --remote`, `wrangler deploy`). Note the printed
   URL, e.g. `https://humble.<your-subdomain>.workers.dev`.
5. Unless PUBLIC_DASHBOARD is "true", set the dashboard password: `npx wrangler secret put DASHBOARD_TOKEN` (paste a long random string,
   e.g. from `openssl rand -base64 24`). Until it is set, the dashboard API answers 401.
6. Add the tracker to the Astro layout's `<head>` (see below), deploy the blog, open
   `https://humble.<your-subdomain>.workers.dev/`, enter the token. The first pageview shows in the
   "last 5 min" line at once; tiles and charts include it right away too (the uncompacted tail is
   merged at query time), and the hourly cron folds it into column blobs and rollups.

## Script tag for the Astro layout

workers.dev (works immediately):

```html
<script is:inline defer src="https://humble.<your-subdomain>.workers.dev/script.js" data-site="dimailin.com"></script>
```

First-party (recommended: ad-block lists that match `*.workers.dev` or `/script.js` on third-party hosts
do not apply). wrangler.d1.jsonc has `"routes": [{ "pattern": "dimailin.com/_a/*", "zone_name": "dimailin.com" }]`
enabled (apex only); to deploy for another domain, change or remove it. Then:

```html
<script is:inline defer src="/_a/script.js" data-site="dimailin.com"></script>
```

The dashboard is then also at `https://dimailin.com/_a/`. `is:inline` stops Astro from bundling the
script (it must keep `document.currentScript`). Put it in `<head>`: with `<ClientRouter />` Astro keeps
head scripts across navigations, and the tracker counts each navigation itself (pushState,
replaceState, popstate, `astro:page-load`; one pageview per path change). Optional attributes:
`data-dnt` (respect Do Not Track / Global Privacy Control), `data-api` (custom endpoint).
Custom events: `humble("subscribe", { via: "rss" })`.

## Deploy to Cloudflare button (prepared, not used)

```markdown
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Dimirolz/humble/tree/spikes/cf-serverless/spikes/cf-serverless)
```

Requirements: the repository must be public. The subdirectory is self-contained (own package.json and
lock file), and the button reads `wrangler.jsonc` (the v0.3 DO log; the button flow was written for the D1 mode and is not re-verified): the D1 binding has no `database_id`, so Cloudflare
provisions it. `npm run deploy:d1` applies migrations before `wrangler deploy` (the documented pattern),
and `DASHBOARD_TOKEN` is prompted from `.dev.vars.example` with the description in package.json
`cloudflare.bindings`.

## Settings (wrangler.d1.jsonc `vars`)

| var | default | meaning |
|---|---|---|
| SITES | dimailin.com | allow-list of `data-site` values (comma-separated); others get 202 `{ok:false}` and are dropped |
| PUBLIC_DASHBOARD | true | the dashboard and its aggregates (API v1) without a token (see below); "false" requires DASHBOARD_TOKEN |
| TZ | Asia/Tbilisi | time zone for Today / 7 days / 30 days |
| PREFIX | /_a | stripped when served from the zone route |
| BLOB_BACKEND | d1 | `r2` stores column blobs in R2 (add the `r2_buckets` binding) |
| LOG_TRIM | delete | `drop` uses per-day log tables |
| LAZY_COMPACT_EVERY / COMPACT_ON_QUERY | off | compaction without the cron |

## Public dashboard (`PUBLIC_DASHBOARD=true`)

Since v0.4.1 a public dashboard exposes **aggregates only**. Without a token, anyone can use:
- the dashboard page and the tracker (static assets under `/_a/`);
- ingest (`POST /api/event`) and `GET /api/health`;
- the four API v1 endpoints the dashboard reads: `GET /api/v1/config`, `POST /api/v1/overview`,
  `POST /api/v1/list`, `GET /api/v1/realtime`. These answer fixed grouped numbers over whole periods (totals,
  the top lists, the visitors on the site now).

Everything else needs `DASHBOARD_TOKEN` (`authorization: Bearer …` or `?token=`), and answers 401
`{"error":"unauthorized"}` without it, checked before any storage or cache lookup:
- event-level data: parts/objects (`/api/o/*`), `/api/bundle` (the log tail), `/api/manifest`, `/api/read` and
  `/api/fx` (raw ranges and filter-set blocks), D1 mode's `/api/blob` and `/api/tail`;
- arbitrary queries: `/api/query`; and `/api/config`, `/api/realtime` (v0.3 endpoints);
- maintenance: `/api/compact`, `/api/migrate`, the one-off `/api/admin/rewrite` (pre-v0.5 data through the v0.5
  URL hygiene, docs/CUTOVER-v05.md), and `/api/test/*` in test mode.

Answers to the token holder are `private` (objects: `private, max-age=31536000, immutable`), so no shared cache
keeps them. The thin and browser-compute builds (`dashboard/`, `browser.html`) read raw parts, so they need the
token even on a public dashboard. The rule is checked by `scripts/access-test.sh` (every route × public on/off ×
no token / wrong token / owner token) and `scripts/access-mutants.py`.

Before v0.4.1, the public flag also opened the raw endpoints above: per event the time (microseconds), path,
referrer, UTM values, country and city, browser/OS with versions, device class, custom events and a visitor
hash that changes daily. Never served, before or after: daily salts, IPs and full user agents (none are
stored), the Cloudflare token, and secrets.

## Privacy

There are no cookies and no client storage on the blog. The visitor id is SHA-256(daily salt, site, IP,
UA) truncated to 16 bytes. The salt sits in D1, rotates at UTC midnight, and is deleted 2 days later.
Neither the IP nor the full UA is stored, only the parsed browser, OS and version. Country and city come
from `request.cf`. Bots (UA list) and unknown sites are dropped at ingest.
