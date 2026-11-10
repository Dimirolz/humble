# humble dashboard (SolidJS): calm-color, blue

The Cloudflare build of humble's dashboard (v0.4 candidate, branch `spikes/cf-v04`), wired to the API v1 in the
site's Durable Object (`src/data/adapter.ts`, contract `CONTRACT.md`; `scripts/build-dashboard.mjs` inlines it
into `public/_a/index.html`).
- The data path is from the first v0.4 build: one request per view, the early overview request from `index.html`, the
  kept copy per view in localStorage with an etag check, realtime every 30 s while visible (5 min after 10 min
  without input).
- The design is `calm-color` with the blue palette (spikes/design-calm, `spikes/design-calm-color/`), Dima's pick on 2026-11-10. It replaces the Kumo-inspired look; that branch, spikes/dashboard-design, keeps it.
- Dropped from the review build: the palette swatches, `?accent=`, the other three palettes and the fixture
  switches (`?data=`, `?lat=`, `?state=`, `?fail=`).

## The screen
1. **Header**: "humble", the site, and "● N reading now". The dot is filled blue when someone is on the site and an
   empty ring when nobody is. Tap it for the pages read in the last 5 minutes.
2. **Sticky bar**: the periods as words (Today / 7 days / 30 days; the chosen one is ink with a blue underline).
   Below it, the filter row is always one line high: "Tap any row to filter", or the chips plus "Clear all".
   A filter never moves the page.
3. **The answer**: one 40 px number (the chosen metric over the period) and one line that compares it in words,
   e.g. "1% more than the previous 7 days (49,499)". While the chart is read (hover, touch, arrow keys), the
   number is that bucket's, and the line names the day and the previous period's value. There is no tooltip box.
4. **Chart**: blue bars. The previous period is a faint column with a solid tick. The unfinished bucket is
   lighter. **The 1%**: when every bucket has 12 or fewer visitors (or pageviews), the chart becomes a tally
   with one blue dot per reader.
5. **Strip**: Visitors / Views / Bounce / Duration with "↑ 12%"-style deltas in grey (no good/bad colours). Tap one
   to put it on the chart; the chosen one has a blue rule.
6. **Lists** (no cards, hairlines): Pages | Entry | Exit; Referrers | UTM; Countries; Browsers | OS | Devices;
   Events. Each row has a blue-tint bar, the value and its share. Click a row to filter; click it again to
   remove the filter. "Show all N" opens a sheet with search.
7. **Footer**: the exact ranges, the time zone, and the theme words Auto / Light / Dark.
8. **URL = state**: `?p=30d&m=pageviews&f=country:DE&v=path`, plus `?site=` and `#token=` as in the first v0.4 build.

## Motion (hard rules, checked by `bench/record.mjs`)
- Numbers and words swap in one frame. Every word about the period follows the data on screen, not the tapped
  button. There is no fade, slide or count-up.
- Nothing blanks. A later load keeps the old view until the new one is in, and the page never dims.
- Loading is a 2 px blue line at the top, visible only after 300 ms.
- The filter row is reserved. Bars and list fills change size in 150 ms (transform/width), only after the first
  answer is on screen, and not under `prefers-reduced-motion`.
- On a reload the kept copy is the first frame drawn (no skeleton), and the answer replaces it in one frame.

## Colour (blue; `src/styles.css`)
| | accent | list tint | hover / selected tint | previous period | page |
|---|---|---|---|---|---|
| light | #1560d4 | #e4ecfa | #d2e0f6 | #7d8799 | #fbfcfe |
| dark | #6ea8ff | #1d283a | #25344c | #6f7a8f | #0e1014 |

Text is neutral (ink #1c1c1a / #ededea, greys #62615d, #73726c / #a5a49e, #8b8a84). WCAG ratios measured in Chrome on the
built page (`bench/contrast.mjs`), all pass:

| | ink | secondary | tertiary | accent on page | row text on tint / selected | share on tint / selected | bar on read column | previous tick |
|---|---|---|---|---|---|---|---|---|
| light | 16.63 | 6.04 | 4.70 | 5.60 | 14.37 / 12.79 | 5.22 / 4.64 | 4.84 | 3.53 |
| dark | 16.23 | 7.62 | 5.50 | 7.90 | 12.64 / 10.69 | 5.93 / 5.02 | 6.15 | 4.40 |

Text needs 4.5:1 and marks 3:1.

## Checks
```sh
npm ci --ignore-scripts && npm run build                  # tsc + vite (the Worker build is ../scripts/build-dashboard.mjs)
node bench/smoke.mjs --base http://127.0.0.1:8797/_a/ --now 1744415111454299 --data 1m          # 25 checks + shots/
node bench/smoke.mjs --base http://127.0.0.1:8798/_a/ --now 1794318560000000 --data prod --search orb
node bench/contrast.mjs --base http://127.0.0.1:8798/_a/ --now 1794318560000000
node bench/record.mjs motion-1m --base http://127.0.0.1:8797/_a/ --now 1744415111454299 [--net fast4g] [--dark]
```
- The smoke runs against a Worker in test mode: the 1M site, or `../scripts/prod-shape.mjs` ingested into
  `dimailin.com`.
- `record.mjs` writes `shots/<name>.mp4|gif`, plus a per-frame log `shots/<name>.frames.json` that its checks
  read: same-frame swaps, no blank numbers, no dimming, chart y fixed, and the kept copy first on reload.
- Shots: `shots/{1m,prod}-{light,dark,filtered-light,more-light,empty-light,error-light}.png`; videos
  `shots/motion-1m{,-fast4g,-dark}.mp4` and `motion-prod.mp4` (copies in `../docs/v04/`).

## Not done / next
- The "reading now" count shows "–" until the first answer, also on a reload with a kept copy. An old count from
  the copy would be wrong, so it is not drawn.
- Periods (Yesterday, custom, ‹ ›), filter operators and bot paths: as in the first v0.4 build.
- Not tested on a real phone or with VoiceOver/TalkBack.
