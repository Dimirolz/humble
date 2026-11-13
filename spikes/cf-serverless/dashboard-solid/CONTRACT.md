# Data contract: what the dashboard needs from the DO API

The types are in `src/data/contract.ts`; components only see `Adapter`. Implemented by the site's DO in
v0.4 (`src/core/v1.ts` on the server, `src/data/adapter.ts` here); the fixture adapter of
spikes/dashboard-design (`public/fake/api.js`, sets `window.humbleFixture`) still plugs in unchanged.

## Calls (one per view of the screen)

| call | when | endpoint | returns |
|---|---|---|---|
| `config()` | once at start | `GET /api/v1/config` (the Worker answers; no DO request) | `{ site, tz, today }` |
| `overview(q)` | start; every period or filter change | `POST /api/v1/overview` body `{period, filters, rt?, have?, site?}` | `Overview`: everything on the first screen |
| `list(q, dim, {limit, search})` | "Show all" sheet, typing in its search | `POST /api/v1/list` body `{period, filters, dim, limit (1-1000, default 200), search?, site?}` | `ListPage` for one dimension |
| `realtime()` | every 30 s while the tab is visible (5 min after 10 min without input) | `GET /api/v1/realtime[?site=]` | `{ visitors, pages: Row[] }` (last 5 min, top 5 pages) |

Each answer is one Worker request + one DO request (a bad request is a 400 from the Worker, no DO request).
`site` defaults to the Worker's first configured site (`SITES`). In test mode (`TEST_MODE=1`) `now` (µs, body or
`?now=`) sets the clock.

**One request per screen change.** On CF Free each call costs a Worker request plus a DO request out of the
same ~100k/day budget that ingest uses. So:
- `overview` returns tiles, both series and all ten top-10 lists at once;
- the overview also carries `config` and, with `rt: true`, the first `realtime` numbers: a cold load is one
  request (index.html starts it before the JS has loaded);
- `etag`: the overview's answer has one; sent back as `have`, the answer is `{etag, same: true}` (plus the
  riders) when nothing it reads changed. The dashboard keeps the last 24 overviews in localStorage and draws
  the kept copy at once;
- tabs switch locally, without a request;
- realtime polls every 30 s (not 5 s), only while the tab is visible, every 5 min after 10 min without input.

A typical visit is 1 overview + 1-3 more overviews + a few realtime polls, i.e. under 10 requests.

## Types (abridged; see contract.ts)

```ts
type Period = "today" | "7d" | "30d";               // "custom" later: { from, to } local dates
interface Query { period: Period; filters: { dim: Dim; value: string }[] }   // AND; one value per dim
interface Totals { visitors; pageviews; sessions; bounces; duration_us; events }   // sums only
interface Point extends Totals { t: "YYYY-MM-DDTHH:00" }                     // bucket start, site time zone
interface Row { key; visitors; pageviews; events; title? }   // title: path-like dims only (v0.5)
interface ListPage { rows: Row[]; total: number }    // total = distinct keys (for "Show all 1,718")
interface Overview {
  range: { from, to, prevFrom, prevTo: "YYYY-MM-DD"; granularity: "hour" | "day"; partial: boolean };
  totals: Totals; prev: Totals;                      // prev = the comparison period
  series: Point[]; prevSeries: Point[];              // every bucket, zeros included, aligned 1:1
  lists: Record<Dim, ListPage>;                      // top 10 per dimension
  dropped?: { today: Drops; period: Drops };         // v0.5: hits the Worker dropped as bots (CF adapter)
}
type Drops = { total: number; ua?: number; nojs?: number; asn?: number }
```

## Semantics the DO must follow
- **Dimensions**: `path, entry_page, exit_page, ref_host, utm_source, country, browser, os, device, event_name`.
  Key `""` means none or unknown (direct traffic, no UTM). It is a valid filter value. `event_name` omits `""`.
- **Order**: lists are sorted by visitors desc, then key asc; `event_name` is sorted by events desc.
- **Periods** are local days in the site's time zone. `today` is local midnight to now, with 24 hourly buckets
  (future hours are 0). `7d`/`30d` cover the last N days *including today*, with daily buckets.
- **Comparison**: the previous range has the same length and ends where the current one starts.
  - Because the current range ends "now", `prev` totals stop at the same time of day: today until 14:00 is
    compared with yesterday until 14:00 (`partial: true`). Otherwise every delta is negative until midnight.
  - `prevSeries` holds the full buckets (it is the chart's dashed line), aligned with `series` by index.
- **Derived metrics are the client's job**: bounce rate = bounces / sessions, visit duration = duration_us /
  sessions, and deltas = (cur − prev) / prev, "new" when prev = 0. Send sums only, so the DO computes nothing per screen.
- **Filters** apply to the totals, both series and all lists. A filtered list still returns its top rows (the
  filtered value, plus co-occurring values for other dimensions).
- **`list` search**: a case-insensitive substring match on the key, applied before `limit` (≤ 200 in the UI);
  `total` counts the matches.
- **Errors**: any non-2xx is shown as "Could not load the data" with a Retry button. Answer 4xx for a bad query
  (not 500; see the probe).

## v0.5 additions
- **Titles**: rows of `path`, `entry_page`, `exit_page` and realtime `pages` carry `title` (the page's last
  `document.title`, from the DO's side table `titles`) when one is known. The overview's etag gets a `.t<ver>`
  suffix while titles exist, so a title change alone is not `same`.
- **`dropped`**: bot drop counters by reason (`ua` bot user agent, `nojs` no screen class, `asn` cloud/hosting
  network), for today and for the period. It rides outside the etag, on `same` answers too.
- **Link lists**: `list` also takes `dim: "outbound" | "download"` (custom events "Outbound Link: Click" /
  "File Download", key = the `url` prop, ordered by events). Not in the overview; no filter on them yet (M6).

## Size
`overview` at 1M (30 days) is ~13 KB of JSON before compression (~3-4 KB gzip). Series for 30 days carry 6
numbers × 30 × 2 periods. That is the whole data payload of a cold load.

## How the DO answers (src/core/v1.ts)
The overview is planned as 14 `/api/query` queries run through the same path (`serveQueries`: day blocks, the
block cache in DO SQLite, per-query etags), so v1 and `/api/query` cannot disagree:
- `totals` and `series` (`group_by: time:hour|day`) on the current range;
- `totals` on the previous range, clipped to the same time of day (rounded down to 5 minutes);
- `series` on the full previous range;
- 10 × `group_by: <dim>, limit: 0, order_by: visitors|events`: the full list, so `total` = distinct keys;
  only the top 10 travel. `list` is the same query for one dimension; its search is case-insensitive (in TS).

The combined etag = hash of the 14 query etags and `V1_VERSION`. Differential: `scripts/v1-ref.mjs` (an
independent reference from this document) against Go v3, in Node (`do-diff --v1`), the Worker
(`scripts/v1-http.mjs`, also vs `/api/query`) and Chrome through this adapter (`scripts/v1-browser.mjs`).
