# The engine, and its numbers

A short tour for the curious. The code is in [`core/`](../core/README.md); the server around it in `targets/vps/`.
Neither has a line of `unsafe`; the few libraries they use, and the thin border to Wasm for Cloudflare, do.

## How it works

**A view goes to the end of a log.** On a server that is a file. Views that arrive while the disk is busy go into the next
write together, so 200 visitors at once share one `fsync`. The reply is sent only after it. On Cloudflare the log is a
table of the site's Durable Object, and everything after it works the same way.

**A view costs about 0.1 ms of processor time**, half of it in Linux, for the network and the disk. In version 0.6.0 it
was nearly three times as much, and most of the difference was work done again for every view:

- *The country.* The list of address blocks is packed inside the program, and a view unpacked the piece it needed. Now a
  piece is unpacked once, when its first visitor comes, and stays.
- *JSON between two Rust sides.* The core speaks JSON because on Cloudflare its caller is JavaScript. On a server both sides
  are Rust, so now one simply calls the other, and once for each view instead of twice.
- *The two-letter question.* Is this browser one of 760 known bots and agents? Going through the whole list took longer than
  reading the view. Now each pair of letters in the browser's name asks which entries begin with it: mostly none.

**Later the log is packed into columns.** All pages of a day together, all countries together. Every different value is
written once, and each row holds only its number, in as few bits as fit: 40 pages need 6. The browser and the country are
nearly always the same for all rows of a visitor, so they are stored once per visitor. The result is compressed with LZ4 and never changed again.

**Visits are worked out while packing.** Rows are sorted by visitor and time, so a visit, its length, its first and last
page are found in one pass.

**A finished day keeps its totals**, a small table per list: pages, sites, countries and so on. A month is about 30 of
them added up. Three things to know about that:

- *Visitors.* A visitor gets a new id every day (at midnight UTC), so a month's visitors are a plain sum: someone who comes
  on three days counts as three. Where an id lives longer, a database can count the different people of a month, and has to
  do it from the rows. humble cannot; it answers a simpler question, and that makes it fast.
- *Time zones.* Your midnight is not UTC midnight. So the totals of a day are also stored for "until" and "from" each
  of its 96 quarter hours. Your day is the end of one UTC day plus the start of the next. All real time zones fall on a
  quarter hour.
- *Today.* It is not finished, so it is worked out from its rows at each question. That is most of the 40 ms.

**A filter** ("only Germany") asks for combinations that no small table holds. Then the day is worked out from its columns
once, and the result stays in memory, at most 16 MB for everything.

**Crashes.** Files are written completely, synced, then renamed. The list of valid files is replaced as a whole. The tests
stop the server at every single step it makes on the disk, start it again and compare with what it had confirmed: 498
times with a kill, 501 with a power cut (all that was not synced is gone), 724 with a full disk. (The number of steps differs a
little from run to run.) These losses are made by the
program itself, not by pulling a plug.

## The numbers

Measured on 23 December 2026 with version 0.6.1 on a virtual server: 4 shared cores of an AMD EPYC (Rome), 8 GB, Linux 6.12.
The year further down is from 0.6.0; how questions are answered has not changed since. All traffic is invented. The server was held to one core; the program that asks ran on the others. Medians, rounded. The machine
was not idle, so expect the same order of magnitude, not the same digits.

**A million events in 60 days**, 43 pages (`bench.mjs`):

| | |
| --- | --- |
| The program | 4.3 MB (x86_64), 3.8 MB (ARM) |
| Start until the first answer | under 0.05 s |
| Memory after the start / while answering | 3 to 5 MB / 14 MB |
| Memory under full load / with the dashboard open too | 22 to 27 MB / 32 to 38 MB |
| Dashboard, 30 days | 0.2 s the first time, then 40 ms |
| The same for one page or one country | 0.3 to 0.4 s, then 80 ms |
| Page views taken in, 200 connections | about 7,500 a second (6,200 to 8,700). All day long that would be more than 600 million |
| The same with the dashboard open, asked five times a second | about 5,500 a second |
| One view alone | confirmed after 3 ms, nearly all of it the disk |
| On disk | 18 bytes a view |

**A year**, 3,000 pages, 800 linking sites, 120 countries, Berlin time (`duckdb.mjs`). Every question comes after a new view, so
no answer is simply remembered. DuckDB 2.0.1, warm, in one open process.

| 11.7 million events | humble, 1 core | DuckDB, 1 core | DuckDB, 4 cores |
| --- | --- | --- | --- |
| 30 days | 0.18 s | 1.4 s | 0.61 s |
| 30 days, one country | 0.20 s | 0.33 s | 0.20 s |
| 12 months | 0.78 s | 24 s | 5.0 s |
| Most memory | 92 MB | 740 to 1,010 MB | 750 to 820 MB |
| On disk | 259 MB | 194 MB | |

| 100,000 events | humble, 1 core | DuckDB, 1 core | DuckDB, 4 cores |
| --- | --- | --- | --- |
| 30 days | 0.05 s | 0.08 s | 0.08 s |
| 30 days, one country | 0.02 s | 0.07 s | 0.07 s |
| 12 months | 0.15 s | 0.16 s | 0.15 s |
| Most memory | 22 MB | 79 MB | 90 MB |
| On disk | 6 MB | 2 MB | |

- humble answers over HTTP, with all its lists. DuckDB gets the same questions in SQL, except the list of channels, which is
  humble's own summary. Both count visitors per UTC day, so someone who comes on three days is three
  for DuckDB too. If one of the 3,800 compared numbers differs, there are no times.
- DuckDB got help: its own table in the order of day and visitor, small integers for visitors, enums for texts, and each
  visit's length, first and last page worked out in advance. The SQL was written in three ways; the fastest one counts.
- Where DuckDB wins: any question nobody thought of before, and disk space. Its table holds only what the dashboard
  shows; humble also keeps page titles and the ready totals. On a small site those totals are most of the space.
- What the browser sends about a view is 140 bytes of JSON on average. On the busy site humble keeps it in 22, with everything around it.
- The first run of this comparison took humble 17 s for the 12 months. All answers were right, but the server
  worked finished days out from their rows instead of adding up their totals. Now a test counts the bytes read.

**On Cloudflare**, 10,000 views a day use 10% of the free plan's 100,000 requests. More in [DATA.md](DATA.md).

## Run it yourself

Build the server ([VPS.md](VPS.md)), then from the repository's folder:

```sh
export HUMBLE_BIN=$PWD/targets/vps/target/x86_64-unknown-linux-musl/release/humble
node targets/vps/test/demo.mjs /tmp/million 1000000 60      # a few minutes
node targets/vps/test/bench.mjs /tmp/million
node targets/vps/test/load.mjs --conns 200 --data /tmp/million      # views while the dashboard is open, and where the time goes

DUCKDB=/path/to/duckdb node targets/vps/test/duckdb.mjs /tmp/year 100000      # a minute; 10000000 takes 40
```

The crash tests need their own build; the first lines of `targets/vps/test/crash.mjs` say how.
