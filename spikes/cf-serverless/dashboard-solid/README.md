# humble dashboard design (SolidJS)

This is the real dashboard. Pirsch, Umami and Fathom shaped what it shows; Cloudflare's Kumo shaped how it looks (see NOTICE).
It is mobile first. Now (branch spikes/cf-v04) it is the Cloudflare build of humble, wired to the
API v1 in the site's Durable Object (`src/data/adapter.ts`; `scripts/build-dashboard.mjs` builds it into `public/_a/`).
Smoke checks against a running Worker: `node bench/smoke.mjs --base http://127.0.0.1:8797/_a/ --now <µs> --data 1m|prod`.
- Research: `RESEARCH.md`; screenshots of the three demos and of the current live dashboard are in `research/`.
- Data contract for the DO: `CONTRACT.md` and `src/data/contract.ts`.

## The screen
1. **Header** (sticky): site; "● N online" (polled every 30 s while the tab is visible; tap it for the pages);
   period Today / 7 days / 30 days (custom later); theme Auto / Light / Dark.
2. **Filter chips**, in the sticky header since the motion pass ("Country United States ✕", plus "Clear all" from 2 chips on).
   - Click any row to filter. Click the highlighted row again to remove the filter.
   - One value per dimension; filters are ANDed.
3. **Tiles**: Visitors, Pageviews, Bounce rate, Visit duration.
   - Each shows the value and a delta vs the previous period ("↑ 12%"), green when good and red when bad; for bounce
     rate, lower is good. The delta is "new" when the previous period was 0.
   - Tapping a tile switches the chart metric.
4. **Chart**: bars for the current period and a dashed line for the previous one. Hourly for Today, daily otherwise.
   The unfinished bucket is faded.
   - Hover, tap or the arrow keys read a bucket: date, value, and the previous period's value.
   - The reading is announced to screen readers.
5. **Top-list cards**: Pages | Entry | Exit; Referrers | UTM; Countries; Browsers | OS | Devices; Events.
   - Each row shows a background bar, the value and its share.
   - "Show all N" opens a sheet (full screen on phones) with search over the full list.
6. **States**: a skeleton on first load. Later loads keep the old view, dim it and show a thin progress bar.
   - Error: a banner with Retry, keeping the last view.
   - Empty: "No visitors … yet" with a tracker hint, or "No visitors match these filters" with Clear filters.
   - An empty card says "No data for this period".
7. **URL = state**: `?p=30d&m=pageviews&f=country:DE&f=path:/about/&v=path`. Shareable, survives reload, readable by agents.

Demo switches: `?data=real`, `?lat=ms` (fake latency, default 250), `?state=empty|error`, `?fail=1` (the first load
fails, then Retry works), `?noboot=1`.

## Look
Kumo's semantic tokens are ported to plain CSS variables in `src/styles.css`, with light and dark (`data-mode`):
- **Surfaces**: canvas / base / recessed / tint / fill.
- **Lines**: line / hairline.
- **Text**: text / strong / subtle.
- **Shape and type**: 8px cards, 6px controls, xs/sm shadows, 12/13/14/16 px type on the system font.
- **Accent**: our own calm teal (oklch hue 185), not Kumo's blue or Cloudflare orange.

The segmented control, ARIA tabs, cards, pill badges, banners and the sheet are about 10 small Solid components and
CSS; React and Tailwind are not used.

## Numbers (bench/results/, same session as the Solid prototype)
- **Size**:
  - JS 17.9 KB + CSS 3.6 KB gzip = **21.6 KB** (budget 25) before the motion pass; 23.6 KB after it (see Motion).
    The JS includes a 2.2 KB country-name table.
  - HTML 0.8 KB.
  - Not counted, as in the bake-off: the fixture adapter `fake/api.js`, 1.9 KB.
- **First meaningful paint**, 4× CPU + Slow 4G, median of 5, `bench/cold.mjs` from the bake-off:

  | | design | Solid prototype |
  |---|---|---|
  | 1M, data fetch started from index.html (default) | **2098** ms | 2438 ms |
  | 1M, `?noboot=1` (fetch after the JS runs, like the prototype) | 2527 ms | 2438 ms |
  | real dimailin.com data (the fixture cannot boot-fetch) | 2369 ms | 2320 ms |

  - Without the early fetch the design is ~90-150 ms (4-6%) behind the prototype. That is the cost of a richer first
    screen (tiles with deltas, a chart with a comparison line, tabs) and +10 KB.
  - Started from index.html, the first data request overlaps the JS download and wins a full round trip.
  - On the real API the same trick is either a POST from the page, or the Worker embedding the default overview
    in index.html (see CONTRACT.md).
- **Cold-start lesson** (from the profile): `new Intl.DisplayNames` costs **115 ms** at 4× CPU (it loads locale data),
  and `Intl.DateTimeFormat` costs 42 ms. Country names are therefore a generated table (`scripts/gen-countries.mjs`), and dates and
  thousands are formatted by hand. That cut ~170 ms of main-thread work before the first paint.
- **Contrast** (`bench/contrast.mjs`): all 18 token pairs pass WCAG AA in both themes. Text pairs are ≥ 4.5; the lowest
  is 4.77, the country-code badge in light. Non-text pairs (bars, focus ring, comparison line) are ≥ 3; chart bars are 3.77.
- **Keyboard**:
  - Tab order: online, period, theme, 4 tiles, chart, card tabs, rows.
  - Arrow keys work in the tabs (roving tabindex) and in the chart.
  - Rows are toggle buttons (`aria-pressed` when filtered); focus stays on a row after it is clicked (`reconcile` by key).
  - The "Show all" sheet is a native `<dialog>`: Escape closes it and focus returns to the opener.
- **Smoke test** (`bench/smoke.mjs`, 1M and real): 20 checks, including the stale-response guard (Today clicked
  right after 30 days), escaping (the `<img onerror>` path) and URL round trips.

## Motion
Research: RESEARCH.md "Motion" (every Pirsch animation, measured live, plus what Umami and Fathom do). Code:
`src/motion.ts` plus the motion tokens in `src/styles.css`.

**Tokens**: `--ease: cubic-bezier(0.25, 1, 0.5, 1)`, `--t-fast: 120ms` (feedback), `--t: 200ms` (movement), and
`--t-move` (0 under reduced motion). Only transform and opacity move. Nothing animates on the first paint:
`html.motion` is set two frames after the first view.

**What moves**:
- **Period change**:
  - the segmented pill slides;
  - tile values fade in rising (if up) or dropping (if down), no count-up;
  - the new chart bars rise from the axis as one;
  - top-list rows slide to their new rank (FLIP); new rows fade in;
  - cards below a card that shrank slide up.
- **Filter click**: the row label flies into the new chip (View Transition) in the sticky header, and the page
  slides down to make room. Chart bars morph to the filtered heights. Then the same as a period change.
- **Tabs**: the pill slides and the new rows fade in.
- **Loading**: a 2px bar slides under the top edge, only if the load takes over 150 ms.
- **Press**: a 0.97 scale on tiles, buttons and chips; rows darken.
- **Realtime**: one ring pulse per poll that brings visitors.
- **Sheet**: rises 16 px and fades in; the realtime panel drops in.

**Reduced motion**: no movement; values get a short opacity cue, and new rows and the sheet fade.

**Switches**: `?motion=off` gives the same build without motion, for A/B. `/design-before/` serves the pre-motion
build (`dist-before/`, built locally from 9a4c2e8 with the same bench hooks; not committed).

**Videos (phone)**, in `shots/`:
- `motion-after.mp4|gif`;
- `motion-after-cpu4.*` (4× CPU);
- `motion-after-reduced.*`;
- `motion-after-dark.*`;
- `motion-before.*` (the same script before the pass).

Each runs: 7 days → 30 days, a click on `/about/`, then removing the chip.

### Before / after (same session, 4× CPU phone, 1M fixture, medians)
| | before | after |
|---|---|---|
| JS + CSS gzip | 17,972 + 3,628 = **21.6 KB** | 19,433 + 4,194 = **23.6 KB** (budget 25) |
| FMP 1M (boot fetch), ms | 1985 | 1999 (Solid prototype: 2374) |
| FMP real data, ms | 2205 | 2230 |
| Re-render, top-10, API 100 ms: period / filter / unfilter, ms | 39 / 40 / 45 | 51 / 59 / 61 |
| Re-render, top-10, API 0 ms (data lands in the click's task) | 46 / 44 / 52 | 52 / 76 / 57 |
| Chrome dropped frames per period switch (800 ms after the click), API 100 ms | 3.4 (7 presented) | **0.6** (22 presented + 12 partial) |
| Same, per filter click, API 100 ms | 2.8 | 4.0 |
| Same, API 0 ms: period / filter | 3.2 / 2.6 | 3.8 / 6.6 |
| main-thread rAF gaps > 1 frame, period switch, API 100 ms | 1 | 2 |
| "Show all" sheet, 1,718 rows: open / search / clear, ms | 583 / 562 / 660 | 637 / 571 / 661 |
| Reduced motion, re-render (API 100 ms), ms | – | 51 / 42 / 52 |

**How to read it**:
- **Dropped frames**: Chrome's own frame reports (`bench/frames.mjs`, PipelineReporter). "Before" swaps
  in one frame and still drops ~3 (the swap frame is late). "After" animates for ~300 ms, mostly on the
  compositor, so a period switch now drops fewer frames than the instant swap did.
- **The filter click** is the heaviest: View Transition capture, FLIP and the bar morph come together.
- **Re-render** is +10-20 ms per action. Chrome re-styles every animated element on the main thread each frame,
  even when the compositor draws it.
- **What it cost to get here**:
  - the first version (SVG bars, ~50 animated share bars, FLIP measuring every row) cost +40 ms per action and
    6-14 dropped frames;
  - bars became HTML boxes;
  - the share bars no longer animate;
  - the period rise is one animation on the bar container;
  - FLIP looks only into cards on screen;
  - off-screen cards use `content-visibility: auto`.
- **The long list** (1,718-row sheet): unchanged within noise. Its rows do not animate.
- **Benches**:
  - `bench/motion.mjs [n] [--lat ms] [--reduce] [--path /design-before/]` measures re-render, rAF gaps and the
    sheet;
  - `bench/frames.mjs` gives compositor frames;
  - `bench/record.mjs` records the videos.

  Results are in `bench/results/{motion,frames}-{before,after}-lat{0,100}.json` and `cold-*-final.json`.

## Run
```sh
npm ci --ignore-scripts && npm run build             # tsc + vite, ~5 s
sudo systemctl restart dui-serve                      # serves dist/ at /design/ (spikes/dashboard-ui/serve.mjs)
flock /tmp/runs/chrome.lock node bench/smoke.mjs [--data real]     # checks + shots/
flock /tmp/runs/chrome.lock node bench/contrast.mjs
cd ../dashboard-ui && flock /tmp/runs/chrome.lock node bench/cold.mjs design 5    # QS="&data=real" MINROWS=1 for real
node fixtures/gen-1m.mjs; node fixtures/capture-real.mjs   # regenerate fixtures (the capture is read-only POSTs)
```

## Not done / next
- **Periods**: Yesterday, custom ranges and ‹ › stepping. The contract has room (`Period` → `{ from, to }`).
- **Filter operators**: is not / contains (tap a chip, as in Fathom). The contract has `eq` only for now.
- **Bot and scanner paths** in Pages (Pirsch leaks them): needs data-side work.
- **Wiring**: the HTTP adapter (`src/data/adapter.ts`) is written but untested until the DO API exists.
- **Not checked**: no re-render or heap bench this time; it is the bake-off's Solid core with 5 cards instead of 10
  lists. Not tested on a real phone or with VoiceOver/TalkBack.
