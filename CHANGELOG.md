# Changelog

Measured with invented traffic on a virtual server with four shared cores. [docs/ENGINE.md](docs/ENGINE.md) says how, and how to run it yourself.

## 0.8.0

**On your own server, a finished day now forgets its visitor ids**, about three days after it ends. On a busy site that makes the files 30 to 40% smaller; on a small blog it saves nothing.

**There is no way back to 0.7.0 without a backup made before the update.** The storage has a new format, and 0.7.0 refuses to open it. So first:

```sh
sudo humble backup /root/humble-before-update.tar
```

[How to update, and how to go back](https://github.com/Dimirolz/humble/blob/v0.8.0/docs/VPS.md#everyday-things).

| On a server, disk space | 0.7.0 | 0.8.0 |
| --- | --- | --- |
| 11.7 million events in a year | 259 MB | **181 MB** |
| A million events in 60 days | 17.4 MB | **10.8 MB** |
| 20,000 events in 60 days | 0.83 MB | 0.78 MB |
| 79 events in 60 days | 0.19 MB | 0.19 MB |

- **Why the ids can go.** An id is a 16-byte hash made with the day's random salt. It only serves to find the same visitor again later that day, and hashes do not compress. Once the salt is deleted, no new view can get one of these ids. That moment decides, not the clock. The day is then [written once more without them](https://github.com/Dimirolz/humble/blob/v0.8.0/core/app/src/site.rs); how many rows belong to each visitor stays, and every number on the dashboard comes from that. The short hashes in the counters of AI agents stay too.
- **Old days forget as well**, by themselves in the first minutes after the update. 58 days with a million events took 1.7 seconds, a year with 13.7 million about 25. The old files stay for 15 more minutes, so for that time the data needs about 60% more space.
- **Small blogs gain nothing** because a day is a file of its own and takes at least one 4 KB block, with or without ids.
- **Raw files change once.** When a day forgets its ids, `visitor` and `session` get new values, made up from the position in the day. They still tell visitors, visits and days apart. But a file downloaded before cannot be matched by visitor with one of the same day downloaded after. If a very late view reopens the day, they change again.
- **The Cloudflare version does not do this yet.** There the salt is deleted after three days, as before, and the hashes stay.
- **One set of rules for both versions.** What is a person, an AI agent or a bot, and which channel a visit came from, was written twice, in TypeScript and in Rust. Now it is [one Rust crate of pure functions](https://github.com/Dimirolz/humble/blob/v0.8.0/core/rules/src/lib.rs): the server calls it directly, the Worker through the Wasm module it already had. About 1,470 lines are gone. 1,564 recorded answers of 0.7.0 are now a test for both. All are the same but for the links of notes, see below.
- **Fixed where the two disagreed.** On a server: JSON that starts with a byte order mark, as some Windows tools write it, is accepted, and so is more than one space after `Bearer`; revoking an unknown token is a 404, not a 405. On Cloudflare: a token's name is no longer cut in the middle of an emoji, and grouping by a column named `constructor` over MCP is an error message, not an internal error.
- **The link of a note** is stored as you wrote it. Before, `https://example.com/a b` became `https://example.com/a%20b`. It must be http or https, with a host, and at most 500 characters.
- **13 hours under load before the release**, begun by 0.7.0 on two months of its own data and updated in the middle: 623,693 page views on two sites, four `kill -9`, one of them while the old days were being rewritten, six backups restored. The counts per site, day and page matched what the server had confirmed, and the days before the update gave the same answers as before. Of 35,674 views with a mark of their own none was lost or counted twice.

Dashboards and page views are as fast as before. The file for a server is still 4.7 MB. On Cloudflare the upload grew from 243 to 258 KB, because the names of bots and agents take more room in Wasm than in JavaScript. For a few seconds during that update, while the old and the new code run side by side, visits by AI agents may not be counted; people's views are.

## 0.7.0

**humble now uses all the cores your server has.** The same single program, still no database, and every view is still safely on disk before the reply.

| On a server | 0.6.1 | 0.7.0 |
| --- | --- | --- |
| A year of 11.7 million events on the dashboard, 4 cores, first time | 1.7 s | **0.5 s** |
| 30 days filtered by one country, a million events, 4 cores, first time | 0.3 s | **0.08 s** |
| Page views taken in a second, 3 cores | about 11,000 | **about 20,000** |
| Memory to make a Parquet file of a day with 663,000 events | 1,070 MB | **160 MB** |

- **Parallel queries.** A question is cut into whole days, and an unfinished day into slices of its visitors. Threads take the next piece from an [atomic counter](https://github.com/Dimirolz/humble/blob/v0.7.0/core/app/src/crew.rs) and add to sums of their own. The answer is the same to the byte with any number of threads. A step gets extra threads only for cores that neither page views nor other queries are using.
- **tokio instead of a thread per connection.** One worker thread per core. A view that waits for `fsync` is a suspended task, not a blocked thread. As before, one `fsync` confirms every view in the site's queue. Queries run on separate threads, never more of them than cores.
- **An allocator of its own:** [173 lines](https://github.com/Dimirolz/humble/blob/v0.7.0/targets/vps/src/alloc.rs) in front of dlmalloc, the only `unsafe` code in the server itself. Each thread has free lists for 84 sizes, linked through the free blocks, and takes up to 64 blocks per lock. On 3 cores that gave 23,300 page views a second, dlmalloc alone 14,600 ([measured separately](https://github.com/Dimirolz/humble/blob/v0.7.0/docs/ENGINE.md) from the table).
- **Raw files from one buffer.** The events of a day stay encoded in [one buffer](https://github.com/Dimirolz/humble/blob/v0.7.0/core/app/src/raw.rs) and are decoded 100,000 at a time for Parquet. Before, every field of every event was a `String`.
- **One core:** a filtered 30-day dashboard takes 0.15 s instead of 0.29 s the first time, because buffers for unpacked columns are reused from day to day and musl's allocator is gone. Page views are about as fast as before.
- **Also:** on Cloudflare, a POST to an unknown path is a 404, not a 500; the Worker had tried to pass on a request whose body was already used up. And there is a live dashboard to click around in: [dimailin.com](https://dimailin.com/_a/).
- **22 hours under load before the release:** 1.3 million page views on two sites, five `kill -9`, eleven backups restored. The counts per site, day and page matched what the server had confirmed. 67,712 views also carried a mark of their own: none was lost or counted twice. An hour after the load, 1.5 hours after the last `kill -9`, the server used 42 MB.

The file grew from 4.3 to 4.7 MB, and with three cores fully busy and the dashboard open it takes up to 75 MB of memory instead of about 35. To update, replace the file; your data stays as it is, and 0.6.1 can still read it.

## 0.6.1

**Two and a half times the page views on the same single core**, each still safely on disk before the reply.

| On a server, 1 core | 0.6.0 | 0.6.1 |
| --- | --- | --- |
| Page views taken in a second | about 3,000 | **about 7,500** |
| The same with the dashboard open | about 1,800 | **about 5,500** |
| Processor time for one view | 0.3 ms | **0.1 ms** |

- **The country list** is compressed in blocks of 1,024 networks. A block is now [unpacked once and kept](https://github.com/Dimirolz/humble/blob/v0.6.1/targets/vps/src/geo.rs), at most about 6 MB for the countries. Before, it was unpacked for every view.
- **The 760 patterns for bots and agents** are [indexed by their first two letters](https://github.com/Dimirolz/humble/blob/v0.6.1/core/app/src/traffic.rs), so a user agent is compared with a few of them, not with all.
- **A view is parsed once.** The server calls the core directly; before, each view went through it twice, as JSON.
- **Group commit, as before:** views that arrive during an `fsync` share the next one. New: the waiting requests read its result without taking a lock.
- **Cloudflare gains too:** the Rust core takes in a view in 11 µs instead of 31.

The dashboard itself is as fast as before. With it open under full load, memory peaks at up to 38 MB, before at about 31.

## 0.6.0

**The first public version: visitor analytics for a small blog, without cookies, in your own Cloudflare account or on your own server.**

- **On Cloudflare:** it fits the free plan. 10,000 views a day use 10% of its daily requests.
- **On a Linux server:** one file, 4.3 MB for Intel and AMD, 3.8 MB for ARM. No database, no Node, no Docker. It rests at 5 MB of memory and takes about 3,000 page views a second on one core.
- **Storage:** a view is appended to a log and confirmed after `fsync`; views that arrive meanwhile share the next one. Later the log is packed into columns: each value once, rows as bit-packed numbers, then LZ4. A finished day also keeps its totals. [How the engine works](https://github.com/Dimirolz/humble/blob/v0.6.0/docs/ENGINE.md).
- **A year of 11.7 million events:** the 12-month dashboard in 0.8 s on one core, mostly from those totals. DuckDB needs 24 s on one core for the same answers, though it can answer any question and humble does part of this work in advance.
- **About 1,700 simulated crashes:** the [test](https://github.com/Dimirolz/humble/blob/v0.6.0/targets/vps/test/crash.mjs) stops the server at every single step it makes on the disk, by a kill, a power cut (what was not synced is gone) or a full disk, and starts it again. No confirmed view was lost or counted twice.
- **AI agents have a list of their own** and are never counted as readers. Your own agent can ask for the numbers over MCP.

There is no npm package yet, and on Cloudflare no backup outside your account, only an export.
