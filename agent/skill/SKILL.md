---
name: humble
description: Read the owner's web analytics through the humble MCP server (tools sites, overview, list, agents, realtime, export_day, query, raw_export, annotations, annotate; periods up to all time, channels, UTM, cities, outbound links and downloads). Use when asked how a blog or site is doing, where visitors come from, which posts are read, or to explain a traffic change, or which AI agents read the site.
---

# Reading humble analytics

1. Not sure which site? Call `sites`. With one site, `site` can be left out.
2. Start with `overview` (period `7d` unless asked otherwise; also `today`, `yesterday`, `30d`, `90d`, `12mo`, `all`, or `from`/`to` dates). It already contains the previous period of the
   same length and the change; never call it twice to compare.
3. Drill down with `list` (dim `path`, `channel`, `ref_host`, `utm_campaign`, `country`, `city`, `outbound`, `download`, …) and `filters`
   (e.g. `{"ref_host": "news.ycombinator.com"}`). "Where do visitors come from" = `list {"dim": "channel"}`; one channel's
   sources = `list {"dim": "channel", "channel": "Social"}`.
4. "Right now" questions: `realtime`. AI agents (ChatGPT agent, Claude, Devin, automated browsers): `ai_agents` in the
   overview, then `agents` (`agent` for one agent's pages and events).
5. A slice the tools above lack (an hour-of-day profile of one channel, bounce rate of visits from one referrer to one
   section, pages read in visits that started on X, referrers present now but not before): `query` with `group_by`,
   `metrics` and `filters` (ops eq/neq/in/contains/prefix). Read its `notes`.
6. Order inside a visit, per-visit counts, sums inside event props, anything `query` cannot express: `raw_export`
   gives one Parquet file per day and a DuckDB script (needs the raw scope; a `forbidden_scope` error means the token
   lacks it: say what you would need and why, then answer what you can with `query`).
7. Found the cause of a spike or drop? Write it on the owner's chart with `annotate` (ONE short note on the day it
   started, naming the cause and its numbers, e.g. "Hacker News front page: /posts/x/ (6.1k visitors)"). Call
   `annotations` first (no duplicates). Only with evidence from `list` or `query` (ref_host, path, utm_campaign for
   that day vs the days before); never a guess, never noise, never one note per hour. The installer's token has the annotate
   scope; your notes stay private until the owner publishes them, and you change only your own. A `read_only` error
   means this token has no annotate scope: tell the owner (`node ~/humble-analytics/cli/humble.mjs token create --scope annotate`), do not retry.

Rules for the answer:
- **Compare before concluding.** Quote both numbers ("412 visitors, up from 301 the week before"), not only a percentage.
- **Small numbers.** Under ~50 visitors in either period, say the change is within noise; do not invent a cause.
- **Per-day visitors.** humble has no cookies; a reader who comes on 3 days counts 3 times in a 7-day total.
- **Channels overlap.** A reader from two channels on one day counts in both; Direct is the remainder.
- **Three classes.** Bots are removed (`bots_dropped`, by reason and by name); AI agents (automated browsers and AI products that ran the page) are counted apart in `ai_agents`; the human numbers contain neither. Never add agents to visitors. An agent inside a person's own browser counts as a person. A sudden spike from one referrer or one country at odd hours may still be automated: say it might be.
- **Time zone.** Dates are local to the site's `tz` (in every answer). Today's comparison stops at the same time of day yesterday.
- Keep it short: 3–6 lines, the numbers first, then one likely reason if the data supports it.
