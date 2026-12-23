# Design (not built): the browser reads R2 directly from a public bucket

v0.2 serves segment chunks through the Worker: `GET /api/o/<key>` with a `Range` header, answered from the
Cache API when it can be and streamed from R2 (`get(key, {range})`) when it can't. This page describes the
alternative that was written up but not used: the browser fetches the segments straight from a public R2
bucket, so no Worker runs for those requests.

## Shape
- **Bucket:** `humble-blobs` with public access through an `r2.dev` URL or a custom domain. A custom domain
  would be a route or DNS record on dimailin.com, which is out of scope for this spike. Object keys stay
  content hashes (`<site>/<day>/<sha>`), so cached copies never go stale.
- **Manifest:** as now, from the Worker (`/api/bundle`, behind the dashboard token). It holds the keys and
  per-chunk offsets, and the browser builds `Range: bytes=a-b` requests from them.
- **CORS:** a bucket CORS rule allowing `GET` with the `Range` header from the dashboard origin, and exposing
  `Content-Range`, `Content-Length` and `ETag`.
- **Caching:** for custom domains, a Cache Rule ("cache everything", edge TTL one year) on the bucket host.
  On `r2.dev`, Cloudflare doesn't cache and rate-limits the endpoint ("not for production").

## What it would save
- **Worker requests:** one per chunk request that misses the browser cache. At 1M pv/month the default
  30-day view costs ~38 range requests cold and 0 warm. A dashboard that a few people open now and then
  stays far below the 100k/day Free limit, so this is not what limits capacity (see the README ceiling).
- **Worker CPU:** none: `serveObject` only streams.
- **Latency:** one hop fewer for edge-cache misses (browser → R2 instead of browser → Worker → R2).

## Why it isn't used
1. **Privacy:** a public bucket serves every segment to anyone who knows or guesses a key. Keys are content
   hashes, but the site and day prefix is guessable and `list` is not the only way to find keys: every
   dashboard viewer sees them. Segments hold per-visitor rows (hashed daily ids, paths, referrers,
   countries). The Worker path checks the dashboard token, or `PUBLIC_DASHBOARD`, on every request.
2. **No custom domain in scope:** without one, the only public URL is `r2.dev`, which has no edge cache
   and is rate-limited.
3. **Class B operations:** each browser range read becomes an R2 Class B operation with no edge cache in
   front (on `r2.dev`). Through the Worker, the Cache API absorbs repeated reads per colo.
4. **One less moving part to secure:** a CORS rule, a public-access toggle and a cache rule, each a
   possible misconfiguration on someone else's account (humble is meant to be set up by an agent).

## When to switch
For a public dashboard (`PUBLIC_DASHBOARD=true`, as on dimailin.com/_a/) the privacy argument weakens:
the aggregates are public anyway, though the per-visitor rows are still more than the dashboard shows.
With a custom domain and a cache rule, direct reads would remove the Worker from the read path entirely.
The client code would change in one place: `Store.base` for `/api/o/` URLs (dashboard/store.ts).
