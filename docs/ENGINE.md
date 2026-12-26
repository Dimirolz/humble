# The engine, and its numbers

How the engine and the server around it work, and what was measured. The engine is in [`core/`](../core/README.md), the
server in `targets/vps/`. The engine (`core/hbcore`, `core/app`) has no `unsafe` code, and the compiler enforces that. The
server has it in one file, its memory allocator (`targets/vps/src/alloc.rs`). The layer between the engine and Wasm for
Cloudflare (`core/wasm`) and the libraries also use it.

## How it works

**A view goes to the end of a log.** On a server that is a file. Views that arrive while the disk is busy go into the next
write together, so 200 visitors at once share one `fsync`. The reply is sent only after it. On Cloudflare the log is a
table of the site's Durable Object, and everything after it works the same way.

**A view costs about 0.1 ms of processor time**, half of it in Linux, for the network and the disk. A block of the packed
country list is unpacked once and kept, and the list of 760 bots and agents is searched by the first two letters of its
entries.

**A view that waits for the disk holds no thread.** The server runs on tokio: every connection is a task, with one worker
thread per core. The task puts the view into the queue of its site's log and is suspended. The log's writer thread writes
and syncs everything in the queue, then wakes the waiting tasks, and they reply. The server accepts 512 connections at once.
From 256 on it closes each connection after its reply.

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
- *Today.* It is not finished, so it is worked out from its rows at each question. That is most of the 15 ms.

**A finished day forgets its visitor ids** (the VPS version). An id is 16 bytes of a hash, so it cannot be compressed, and
on a busy site the ids are about 40% of the files. They are needed only to find the same visitor again in a later part of
the day. The ids come from the day's salt. When the salt is deleted, about three days later, no new view can have one of
them, so the day's segment is written once more without them; everything else in it is copied as it is. What stays is how
many rows each visitor has, and that is all the numbers need. The deleted salt decides, not the clock: while it is there, a
view that comes late still finds its visitor. Where an id is needed after that (a raw file, a late view that opens the day
again), it is made up from the visitor's position in the day, the day and the site.

**A filter** ("only Germany") asks for combinations that no small table holds. Then the day is worked out from its columns
once, and the result stays in memory, at most 16 MB for everything.

**A large question is split over the free cores.** The engine cuts the work into pieces, whole days or slices of an open
day. Each thread takes the next piece from a shared counter and adds to a sum of its own; the sums are joined at the end.
The answer is the same to the byte with any number of threads. There are never more query threads than cores. Page views
have priority: a view being processed counts as a core in use, and a question gets extra threads only for cores that are
free when it starts a step.

**Memory on the server.** The allocator is a cache per thread in front of the library dlmalloc:

- Each thread has a list of free blocks for each of 84 sizes, up to 32 KB. A free block holds the address of the next one,
  so the lists need no memory of their own. Taking or returning a block needs no lock.
- When a list is empty, the thread fetches up to 64 blocks from dlmalloc under a lock. When a list is longer than two such
  batches, it returns one. A block goes to the list of the thread that frees it. A thread that ends returns everything.
- Rust passes the size when it frees a block, so blocks need no header.
- Blocks of 64 KB and more are mapped directly and go back to the system when they are freed. dlmalloc can only return
  free memory at the end of its heap, and one small block in use there prevents that.
- What remains: memory once taken for small blocks is reused, but rarely goes back to the system. So the code must not make
  millions of them at once. A raw file of a whole day keeps its events in one buffer for this reason: a day of 663,000
  events needs up to 160 MB as Parquet while the file is made, and about 20 MB remain in use after it. The other formats
  are put together as one text first: up to 400 MB as `ndjson.gz`, 700 MB as `ndjson`, nothing of it remains.

The reason for the cache is that dlmalloc needs one lock around it, and several threads then mostly wait for each other
(medians of 5 runs, 200 connections):

| | dlmalloc alone | with the cache |
| --- | --- | --- |
| Page views a second, 1 core | 7,800 | 8,500 |
| Page views a second, 3 cores | 14,600 | 23,300 |
| Memory after 40 minutes at 300 views a second and one quiet minute | 190 MB | 57 MB |

**Crashes.** Files are written completely, synced, then renamed. The list of valid files is replaced as a whole. The tests
stop the server at every single step it makes on the disk, start it again and compare with what it had confirmed: 820
times with a kill, 820 with a power cut (all that was not synced is gone), 1,093 with a full disk. (The number of steps differs a
little from run to run.) These losses are made by the
program itself, not by pulling a plug.

## The numbers

Measured on 24 December 2026 with version 0.7.0 on a virtual server: 4 shared cores of an AMD EPYC (Rome), 8 GB, Linux 6.12.
The size of the program and of the data is from 26 December and version 0.8.0; the times did not change with it.
DuckDB's numbers are from 23 December 2026. All traffic is invented. Unless a line says otherwise, the server was held to one core; the
program that asks ran on the others. Medians, rounded. The machine was not idle, so expect the same order of magnitude, not
the same digits.

**A million events in 60 days**, 43 pages (`bench.mjs`):

| | |
| --- | --- |
| The program | 4.7 MB (x86_64), 4.1 MB (ARM) |
| Start until the first answer | under 0.05 s |
| Memory after the start / while answering | 5 MB / 20 MB |
| Memory under full load / with the dashboard open too | 24 to 28 MB / 31 MB; on three cores up to 75 MB |
| Dashboard, 30 days | under 0.1 s the first time, then about 15 ms |
| The same for one page or one country | 0.15 s, then 30 to 40 ms |
| Page views taken in, 200 connections | about 9,000 a second (7,300 to 11,500) |
| The same with the dashboard open, asked five times a second | about 6,800 a second |
| The same without the dashboard, on three cores | about 20,000 a second (13,000 to 26,000) |
| One view alone | confirmed after 3 to 4 ms, nearly all of it the disk |
| On disk | 11 bytes a view |

**A year**, 3,000 pages, 800 linking sites, 120 countries, Berlin time (`duckdb.mjs`). Every question comes after a new view, so
no answer is simply remembered. DuckDB 2.0.1, warm, in one open process.

| 11.7 million events | humble, 1 core | DuckDB, 1 core | DuckDB, 4 cores |
| --- | --- | --- | --- |
| 30 days | 0.13 s | 1.4 s | 0.61 s |
| 30 days, one country | 0.15 s | 0.33 s | 0.20 s |
| 12 months | 0.58 s | 24 s | 5.0 s |
| Most memory | 88 MB | 740 to 1,010 MB | 750 to 820 MB |
| On disk | 181 MB | 194 MB | |

On four cores humble needs 0.13 s, 0.10 s and 0.32 s for the three questions. The first time a question is asked it takes
longer: 12 months 1.1 s on one core and 0.5 s on four.

| 100,000 events | humble, 1 core | DuckDB, 1 core | DuckDB, 4 cores |
| --- | --- | --- | --- |
| 30 days | 0.03 s | 0.08 s | 0.08 s |
| 30 days, one country | 0.01 s | 0.07 s | 0.07 s |
| 12 months | 0.10 s | 0.16 s | 0.15 s |
| Most memory | 32 MB | 79 MB | 90 MB |
| On disk | 5 MB | 2 MB | |

- humble answers over HTTP, with all its lists. DuckDB gets the same questions in SQL, except the list of channels, which is
  humble's own summary. Both count visitors per UTC day, so someone who comes on three days is three
  for DuckDB too. If one of the 3,800 compared numbers differs, there are no times.
- DuckDB got help: its own table in the order of day and visitor, small integers for visitors, enums for texts, and each
  visit's length, first and last page worked out in advance. The SQL was written in three ways; the fastest one counts.
- Where DuckDB wins: any question nobody thought of before, and disk space on a small site. Its table holds only what the
  dashboard shows; humble also keeps page titles and the ready totals, and there those are most of the space. On the busy site
  humble needs less, because it drops the visitors' ids after three days. DuckDB's table keeps a number for each visitor.
- What the browser sends about a view is 140 bytes of JSON on average. On the busy site humble keeps it in 15, with everything around it.

**On Cloudflare**, 10,000 views a day use 10% of the free plan's 100,000 requests. More in [DATA.md](DATA.md).

## Run it yourself

Build the server ([VPS.md](VPS.md)), then from the repository's folder:

```sh
export HUMBLE_BIN=$PWD/targets/vps/target/x86_64-unknown-linux-musl/release/humble
node targets/vps/test/demo.mjs /tmp/million 1000000 60      # a few minutes
node targets/vps/test/bench.mjs /tmp/million
node targets/vps/test/load.mjs --conns 200 --data /tmp/million      # views while the dashboard is open, and where the time goes

DUCKDB=/path/to/duckdb node targets/vps/test/duckdb.mjs /tmp/year 100000      # a minute; 10000000 takes 40. The size on disk: run it again 15 minutes later
```

The crash tests need their own build; the first lines of `targets/vps/test/crash.mjs` say how.
