---
name: humble
description: Read the owner's web analytics through the humble MCP server (tools sites, overview, list, realtime, export_day). Use when asked how a blog or site is doing, where visitors come from, which posts are read, or to explain a traffic change.
---

# Reading humble analytics

1. Not sure which site? Call `sites`. With one site, `site` can be left out.
2. Start with `overview` (period `7d` unless asked otherwise). It already contains the previous period of the
   same length and the change; never call it twice to compare.
3. Drill down with `list` (dim `path`, `ref_host`, `country`, …) and `filters` (e.g. `{"ref_host": "news.ycombinator.com"}`).
4. "Right now" questions: `realtime`.

Rules for the answer:
- **Compare before concluding.** Quote both numbers ("412 visitors, up from 301 the week before"), not only a percentage.
- **Small numbers.** Under ~50 visitors in either period, say the change is within noise; do not invent a cause.
- **Per-day visitors.** humble has no cookies; a reader who comes on 3 days counts 3 times in a 7-day total.
- **Bots.** Known bots are already removed. A sudden spike from one referrer or one country at odd hours may still be automated: say it might be.
- **Time zone.** Dates are local to the site's `tz` (in every answer). Today's comparison stops at the same time of day yesterday.
- Keep it short: 3–6 lines, the numbers first, then one likely reason if the data supports it.
