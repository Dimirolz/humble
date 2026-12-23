# Data contract: what the dashboard needs from the DO API

The types are in `src/data/contract.ts`; components only see `Adapter`. Implemented by the site's DO in
v0.4 (`src/core/v1.ts` on the server, `src/data/adapter.ts` here); the fixture adapter of
spikes/dashboard-design (`public/fake/api.js`, sets `window.humbleFixture`) still plugs in unchanged.

## Calls (one per view of the screen)

| call | when | endpoint | returns |
|---|---|---|---|
| `config()` | once at start | `GET /api/v1/config` (the Worker answers; no DO request) | `{ site, tz, today, sites }` |
| `sites()` | agents; the dashboard reads `config.sites` | `GET /api/v1/sites` (the Worker answers from `SITES`; no DO request) | `{ sites: [{host, default}], tz }` |
| `overview(q)` | start; every period or filter change | `POST /api/v1/overview` body `{period \| from+to, granularity?, filters, rt?, have?, site?}` | `Overview`: everything on the first screen |
| `list(q, dim, {limit, search, channel})` | a tab whose list is not in the overview (UTM medium, cities, versions); "Show all"; its search | `POST /api/v1/list` body `{period \| from+to, granularity?, filters, dim, limit (1-1000, default 200), search?, channel?, site?}` | `ListPage` for one dimension, with `range` |
| `realtime()` | every 30 s while the tab is visible (5 min after 10 min without input) | `GET /api/v1/realtime[?site=]` | `{ visitors, pages: Row[] }` (last 5 min, top 5 pages) |
| (agents) | raw events of one local day | `GET /api/v1/export?day=YYYY-MM-DD[&site=]` with `Authorization: Bearer <token>`, **also in public mode** (401 without) | NDJSON, one event per line, time order; header `x-events` |

Each answer is one Worker request + one DO request (a bad request is a 400 from the Worker, no DO request).
`site` defaults to the Worker's first configured site (`SITES`). In test mode (`TEST_MODE=1`) `now` (µs, body or
`?now=`) sets the clock.

**One request per screen change.** On CF Free each call costs a Worker request plus a DO request out of the
same ~100k/day budget that ingest uses. So:
- `overview` returns tiles, both series and all ten top-10 lists at once;
- the overview's `config` adds `no_data_yet: true` while the site has never logged a view (v0.5 first-run screen; free:
  the DO's log head); `GET /api/v1/config` never carries it;
- the overview also carries `config` and, with `rt: true`, the first `realtime` numbers: a cold load is one
  request (index.html starts it before the JS has loaded);
- `etag`: the overview's answer has one; sent back as `have`, the answer is `{etag, same: true}` (plus the
  riders) when nothing it reads changed. The dashboard keeps the last 24 overviews in localStorage and draws
  the kept copy at once;
- tabs switch locally, without a request;
- realtime polls every 30 s (not 5 s), only while the tab is visible, every 5 min after 10 min without input.

A typical visit is 1 overview + 1-3 more overviews + a few realtime polls, i.e. under 10 requests.
Opening a tab whose list is not in the overview (UTM medium/campaign/term/content, cities under a country,
browser/OS versions under a browser/OS) costs one `list` request, fetched once per view; while such a tab stays
open, each later view fetches its list in parallel with the overview (two requests per view instead of one).

Examples (token as `Authorization: Bearer`; `site` may be omitted for the default site):
```sh
curl -s $W/api/v1/sites                                    # {"sites":[{"host":"dimailin.com","default":true}],"tz":"Asia/Tbilisi"}
curl -s $W/api/v1/overview -d '{"period":"12mo","filters":[]}'          # month buckets
curl -s $W/api/v1/overview -d '{"from":"2026-01-01","to":"2026-03-31","granularity":"week","filters":[]}'
curl -s $W/api/v1/list -d '{"period":"30d","dim":"channel","filters":[]}'                    # Direct, Search, ...
curl -s $W/api/v1/list -d '{"period":"30d","dim":"channel","channel":"Search","filters":[]}'  # its referrers / mediums
curl -s $W/api/v1/list -d '{"period":"all","dim":"city","filters":[{"dim":"country","value":"GE"}]}'
curl -s "$W/api/v1/export?day=2026-11-08" -H "authorization: Bearer $TOKEN"   # NDJSON
```
Every overview and list answer carries `range: {period, from, to, prevFrom, prevTo, days, granularity, partial, tz}`:
the resolved local dates and the time zone.

## Types (abridged; see contract.ts)

```ts
type Period = "today" | "yesterday" | "7d" | "30d" | "90d" | "12mo" | "all" | "custom";
type Granularity = "hour" | "day" | "week" | "month";
interface Query { period: Period; from?: string; to?: string;   // custom: local dates YYYY-MM-DD, both inclusive
  granularity?: Granularity; filters: { dim: Dim; value: string }[] }   // AND; one value per dim
interface Totals { visitors; pageviews; sessions; bounces; duration_us; events }   // sums only
interface Point extends Totals { t: "YYYY-MM-DDTHH" | "YYYY-MM-DD" }      // bucket start, site time zone
interface Row { key; visitors; pageviews; events; dim?; title? }  // dim: a channel's part (ref_host | utm_medium); title: path-like dims (v0.5)
interface ListPage { rows: Row[]; total: number }    // total = distinct keys (for "Show all 1,718")
interface Overview {
  range: { period; from; to; prevFrom; prevTo: "YYYY-MM-DD"; days; granularity; partial: boolean; tz };
  totals: Totals; prev: Totals;                      // prev = the comparison period
  series: Point[]; prevSeries: Point[];              // every bucket, zeros included, aligned 1:1
  lists: Record<OvDim, ListPage>;                    // top 10 per dimension (the ten + host + channel)
  dropped?: { today: Drops; period: Drops };         // v0.5: hits the Worker dropped as bots (CF adapter)
  agents?: Agents | null;                            // v0.6: AI agents (side tables); null = a filter agents cannot follow
}
type Drops = { total: number; ua?: number; nojs?: number; asn?: number; [named: `${"ua" | "nojs"}/${string}`]: number }
interface AgentSum { hits; events; visitors: number | null }       // visitors: null under a path filter
interface AgentRow { key; name; hits; events; visitors: number | null }   // key = agent id (list or signal id)
interface AgentPage { key; hits; agents; title? }                  // key = stored path (or event name)
interface Agents extends AgentSum { prev: AgentSum; top: AgentRow[]; agents_total; pages: AgentPage[]; pages_total; path? }
```

## Semantics the DO must follow
- **Dimensions**: the overview has `path, entry_page, exit_page, ref_host, utm_source, country, browser, os, device,
  event_name, host, channel`; `list` also takes `utm_medium, utm_campaign, utm_term, utm_content, city,
  browser_version, os_version`. All but `channel` are filters too.
  Key `""` means none or unknown (direct traffic, no UTM). It is a valid filter value. `event_name` omits `""`.
- **Channels** (`src/core/channels.ts`, the one table): Direct, Search, Social, Email, AI assistants, Referral, Paid.
  A non-empty utm_medium decides (cpc/paid/... Paid, email/newsletter Email, social Social, organic Search, ai AI,
  any other Referral); without one, the referrer host (lists of AI assistants, webmail, search engines, social
  sites; anything else Referral). Direct = visitors − the other channels, at least 0. **Known over-count**: visitors
  are counted per referrer row and day, so a reader who came from two channels on one day counts in both, the
  channels can add up to more than the visitors total, and Direct shrinks by the same amount. A hit with
  utm_source but no utm_medium and no referrer is Direct.
- **Order**: lists are sorted by visitors desc, then key asc; `event_name` is sorted by events desc.
- **Periods** are local days in the site's time zone. `today` is local midnight to now, with 24 hourly buckets
  (future hours are 0); `yesterday` is the day before. `7d`/`30d`/`90d` cover the last N days *including today*;
  `12mo` starts on the 1st of the month 11 months ago; `all` starts on the first local day with data (at most
  3,660 days); `custom` is `from..to` (≤ 3,660 days, 2000-2099).
- **Buckets** (unless `granularity` is given): 1 day hourly, ≤ 62 days daily, ≤ 200 days weekly (Monday starts),
  longer monthly (the 1st). The first and last buckets may be partial weeks/months; `t` is the bucket's first day
  inside the range. A custom range with a granularity finer than allowed (hour > 7 days, day > 800 days) is a 400;
  a preset asked too fine is coarsened. Visitors in a week/month bucket are the sum of daily visitors.
- **Comparison**: the previous range has the same length and ends where the current one starts (for `all`:
  the same number of days before the first day).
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
- **AI agents (v0.6)**: `agents` in the overview: the period's agent page views, events and
  visitors, the previous period (clipped like `prev`), the top 5 agents and the top 5 pages they read; under a path
  filter cut to that page (visitors null); under any other filter `null`. Outside the etag, like `dropped` (a `same`
  answer carries it too; the adapter puts it on the cached overview). `list` takes `dim: "agent" | "agent_page" |
  "agent_event"` with an optional `agent` (an id: that agent's pages/events) and a path filter only (other filters:
  400). The human numbers never include agents (napkin/AGENTS.md). The dashboard shows them in the "AI agents" block
  under the lists (`src/parts/Agents.tsx`): tapping an agent loads its pages (one list request); tapping a page filters
  the dashboard by it.
- **Link lists**: `list` also takes `dim: "outbound" | "download"` (custom events "Outbound Link: Click" /
  "File Download", key = the `url` prop, ordered by events). Not in the overview; no filter on them yet (M6).
  The dashboard shows them as the Events card's "Outbound" / "Downloads" tabs, only when the period's event list has
  that event; a row opens the URL (http/https only) instead of filtering.
- **First run**: the overview's `config.no_data_yet`; the adapter keeps it on the overview it caches (`Overview.no_data_yet`),
  so each site in the switcher has its own first-run state.

## Annotations (v0.5 N4)
Dated notes on the timeline ("post X published", "hit HN", "newsletter sent"), by the owner or the owner's agent.
- **Read**: the overview carries the period's notes as `annotations: Note[]` (oldest first) in the same answer: no
  extra request. `Note = {id, date (local), time? (HH:MM local), text (≤ 280), url?, author ("owner" or the token's
  name), by: "owner"|"agent", visibility: "private"|"public", created, updated}`. Any key sees every note; without a
  key (public dashboard) only `public` ones. The etag gets `.n<ver>` (+`p` for the public copy) while notes exist,
  so a note edit is never answered `same`, and a key's copy never answers a public request.
- **Rights**: the overview's `config.can_annotate` (owner key or annotate token) shows the chart's add/edit
  controls; `config.can_publish` (owner key only) shows the "public" box.
- **Write**: `POST /api/v1/annotations` `{site?, date, time?, text, url?, visibility?}` → 201 `{annotation}` (200
  `{duplicate: true}` for the same text on the same day); `PATCH /api/v1/annotations/<id>[?site=]` with the changed
  fields (null clears `url`/`time`); `DELETE /api/v1/annotations/<id>[?site=]`; `GET /api/v1/annotations[?site=&from=&to=]`.
  Errors `{code, message, hint}`: 400 `bad_argument`, 401, 403 `read_only` / `owner_only` / `not_yours`, 404, 429 `too_many`.
- **Rules**: an annotate token writes `private` notes only and changes only its own; the owner changes any note and
  alone publishes. At most 10 notes per local day, 5,000 per site. Rows are written only on edit.
- **Dashboard**: a 10 px lane under the bars holds a marker per bucket with notes (owner: dot; agent: diamond; both
  grey, the picked one accent). Tapping a bucket picks it: its notes open in a card laid over the tiles (nothing
  below moves); with `can_annotate`, a bucket without notes turns the legend row into "+ Add a note on <day>". After
  an edit the answer goes on screen at once and the kept copy is patched; no overview request.

## Who may call what (v0.4.1 rule, v0.5 routes)
Token scopes (src/core/scopes.ts): every token reads; `annotate` and `raw` are grants on top, and combine
(`annotate,raw` has both columns' rights).

| route | none (public off) | none (public on) | read token | annotate token | raw token | owner |
|---|---|---|---|---|---|---|
| `GET /api/v1/config`, `GET /api/v1/sites`, `POST /api/v1/overview`, `POST /api/v1/list`, `GET /api/v1/realtime` | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/v1/annotations` | 401 | 200 (public notes only) | 200 | 200 | 200 | 200 |
| `POST /api/v1/annotations`, `PATCH`/`DELETE /api/v1/annotations/<id>` | 401 | 401 | 403 `read_only` | 2xx (private, own notes) | 403 `read_only` | 2xx |
| `GET\|HEAD /api/v1/raw/<site>/<day>.parquet\|.ndjson.gz\|.ndjson` | 401 | 401 | 401 | 401 | 200 / 206 | 200 / 206 |
| `GET /api/v1/export?day=` (raw events) | 401 | 401 | 401 | 401 | 401 | 200 |
| `POST /api/mcp` tools/call (read tools, incl. `query`) | tool error `unauthorized` | same | 200 | 200 | 200 | 200 |
| `POST /api/mcp` tools/call `annotate` | tool error `unauthorized` | same | tool error `read_only` | 200 | tool error `read_only` | 200 (as an agent) |
| `POST /api/mcp` tools/call `raw_export` | tool error `unauthorized` | same | tool error `forbidden_scope` | tool error `forbidden_scope` | 200 | 200 |
| raw: `/api/o/*`, manifest, bundle, read, fx, query, `/api/config`, `/api/realtime`, admin, `/api/tokens` | 401 | 401 | 401 | 401 | 401 | 200 |
| `POST /api/event`, `GET /api/health` | open | open | open | open | open | open |

## Size
`overview` at 1M (30 days) is ~14 KB of JSON before compression (~4 KB gzip). Series for 30 days carry 6
numbers × 30 × 2 periods; 12 months are 12 month buckets (~10 KB). That is the whole data payload of a cold load.

## Export
The dashboard downloads any list ("Show all" sheet: CSV/JSON, as searched, up to 1,000 rows) and the whole view
(footer: totals, previous totals, both series and every list on screen; CSV in long form `section,key,...`).
CSV cells starting with `= + - @` are prefixed with `'`. Agents use `GET /api/v1/export?day=`: the raw events of
one local day, decoded from the stored records (`src/core/export.ts`): `{t, ts, type, visitor, path, ...}` with
`visitor` the day's salted id (rotates daily, not a person); empty fields are omitted.

## How the DO answers (src/core/v1.ts)
The overview is planned as 16 `/api/query` queries run through the same path (`serveQueries`: day blocks, the
block cache in DO SQLite, per-query etags), so v1 and `/api/query` cannot disagree:
- `totals` and `series` (`group_by: time:hour|day`) on the current range;
- `totals` on the previous range, clipped to the same time of day (rounded down to 5 minutes);
- `series` on the full previous range;
- 12 × `group_by: <dim>, limit: 0, order_by: visitors|events` (the ten, host, utm_medium): the full list, so
  `total` = distinct keys; only the top 10 travel. `list` is the same query for one dimension; its search is
  case-insensitive (in TS);
- `channel`: totals + the full ref_host and utm_medium lists, then, only if the range has a utm_medium, a second
  pass: ref_host filtered to `utm_medium = ""` (a hit with a medium is counted by its medium, not its referrer);
- week/month buckets are summed from the daily series in TS (`bucketOffsets`).

The combined etag = hash of the query etags and `V1_VERSION`. Differential: `scripts/v1-ref.mjs` (an
independent reference from this document) against Go v3, in Node (`do-diff --v1`), the Worker
(`scripts/v1-http.mjs`, also vs `/api/query`) and Chrome through this adapter (`scripts/v1-browser.mjs`).
