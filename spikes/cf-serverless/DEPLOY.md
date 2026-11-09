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
| PUBLIC_DASHBOARD | true | dashboard and read-only stats API without a token (see below); "false" requires DASHBOARD_TOKEN |
| TZ | Asia/Tbilisi | time zone for Today / 7 days / 30 days |
| PREFIX | /_a | stripped when served from the zone route |
| BLOB_BACKEND | d1 | `r2` stores column blobs in R2 (add the `r2_buckets` binding) |
| LOG_TRIM | delete | `drop` uses per-day log tables |
| LAZY_COMPACT_EVERY / COMPACT_ON_QUERY | off | compaction without the cron |

## Public dashboard (`PUBLIC_DASHBOARD=true`)

With it, `/_a/` and the read-only stats API (`/api/config`, `/api/realtime`, `/api/query`, `/api/bundle`,
`/api/manifest`, `/api/blob`, `/api/tail`) need no token, and the UI shows no token form. `POST /api/compact` and
the test endpoints still need `DASHBOARD_TOKEN` (without the secret they are simply closed; the cron compacts).
Not reachable through any endpoint: daily salts, IPs and full user agents (none are stored), the
Cloudflare token, and secrets. What *is* public, by design of the browser-side filtered views:
- the aggregates on the dashboard, and
- the event-level data behind them: column blobs and the uncompacted log tail. Per event that is the time
  (microseconds), path, referrer host/path, UTM values, country and city, browser/OS with versions, device
  class, custom event names and props, plus a 16-byte visitor hash that changes every UTC day. So anyone can
  follow one visitor's path through the site within a day (not across days). On a small blog, city + browser
  version + time can single someone out in combination; set PUBLIC_DASHBOARD=false if that matters.
- Cost: a public stats API spends the owner's D1 reads (Free: 5M rows/day). One dashboard view reads tens
  of rows, so this only matters under deliberate abuse; blob range requests are capped (512 ranges, 64 MiB each).

## Privacy

There are no cookies and no client storage on the blog. The visitor id is SHA-256(daily salt, site, IP,
UA) truncated to 16 bytes. The salt sits in D1, rotates at UTC midnight, and is deleted 2 days later.
Neither the IP nor the full UA is stored, only the parsed browser, OS and version. Country and city come
from `request.cf`. Bots (UA list) and unknown sites are dropped at ingest.
