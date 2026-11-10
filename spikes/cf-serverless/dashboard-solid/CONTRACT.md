# Data contract: what the dashboard needs from the DO API

The types are in `src/data/contract.ts`; components only see `Adapter`. To wire the dashboard to the real
API ("the DO computes everything"), write one adapter. Nothing else changes. Today there are two adapters:
- the fixture adapter, `public/fake/api.js` (synthetic 1M, or captured real data);
- an untested HTTP one, `src/data/adapter.ts`, for the endpoints proposed below.

## Calls (one per view of the screen)

| call | when | proposed endpoint | returns |
|---|---|---|---|
| `config()` | once at start | `GET /api/v1/config` | `{ site, tz, today }` |
| `overview(q)` | start; every period or filter change | `POST /api/v1/overview` body `Query` | `Overview`: everything on the first screen |
| `list(q, dim, {limit, search})` | "Show all" sheet, typing in its search | `POST /api/v1/list` | `ListPage` for one dimension |
| `realtime()` | every 30 s while the tab is visible | `GET /api/v1/realtime` | `{ visitors, pages: Row[] }` (last 5 min) |

**One request per screen change.** On CF Free each call costs a Worker request plus a DO request out of the
same ~100k/day budget that ingest uses. So:
- `overview` returns tiles, both series and all ten top-10 lists at once;
- tabs switch locally, without a request;
- realtime polls every 30 s (not 5 s), only while the tab is visible.

A typical visit is 1 config + 1 overview + 1-3 more overviews + a few realtime polls, i.e. under 10 requests.

## Types (abridged; see contract.ts)

```ts
type Period = "today" | "7d" | "30d";               // "custom" later: { from, to } local dates
interface Query { period: Period; filters: { dim: Dim; value: string }[] }   // AND; one value per dim
interface Totals { visitors; pageviews; sessions; bounces; duration_us; events }   // sums only
interface Point extends Totals { t: "YYYY-MM-DDTHH:00" }                     // bucket start, site time zone
interface Row { key; visitors; pageviews; events }
interface ListPage { rows: Row[]; total: number }    // total = distinct keys (for "Show all 1,718")
interface Overview {
  range: { from, to, prevFrom, prevTo: "YYYY-MM-DD"; granularity: "hour" | "day"; partial: boolean };
  totals: Totals; prev: Totals;                      // prev = the comparison period
  series: Point[]; prevSeries: Point[];              // every bucket, zeros included, aligned 1:1
  lists: Record<Dim, ListPage>;                      // top 10 per dimension
}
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

## Size
`overview` for the 1M fixture (7 days) is 9.1 KB of JSON, 2.3 KB gzip. Series for 30 days carry 6 numbers ×
30 × 2 periods. That is the whole data payload of a cold load.

## Mapping onto today's `/api/query` (no new endpoint needed)
The current batch endpoint accepts a `queries` array where every query has its own `from`/`to`. So one POST can
carry everything `overview` needs (`fixtures/capture-real.mjs` does exactly this, as 2 POSTs for clarity):
- `totals` and `series` (`group_by: time:hour|day`) on the current range;
- `totals` on the previous range, clipped to now − N days;
- `series` on the full previous range;
- 10 × `group_by: <dim>, limit: 10, order_by: visitors|events`.

`total` (distinct keys) is not in today's result. The capture uses `limit: 1000` and counts rows; the DO should
return a count. `list` search needs a "contains" match on the grouped key, or the adapter fetches `limit: 1000`
and filters locally (fine at blog scale). Realtime maps to the existing `/api/realtime`.
