# Changelog

Measured with invented traffic on a virtual server with four shared cores. [docs/ENGINE.md](docs/ENGINE.md) says how, and how to run it yourself.

## 0.7.0

**humble now uses all the cores your server has.** The same single program, still no database, and every view is still safely on disk before the reply.

| On a server | 0.6.1 | 0.7.0 |
| --- | --- | --- |
| A year of 11.7 million events on the dashboard, 4 cores, first time | 1.7 s | **0.5 s** |
| 30 days filtered by one country, a million events, 4 cores, first time | 0.3 s | **0.08 s** |
| Page views taken in a second, 3 cores | about 11,000 | **about 20,000** |
| Memory to make a Parquet file of a day with 663,000 events | 1,070 MB | **160 MB** |

- **One core gains too:** a filtered dashboard opens in half the time, 0.15 s instead of 0.29 s. Page views on one core stay about as fast as before.
- **Its own memory allocator:** 173 lines of Rust that let the threads work almost without waiting for each other.
- **A live dashboard to click around in:** [dimailin.com](https://dimailin.com/_a/).
- **Fixed on Cloudflare:** a POST to an unknown path answers 404, not 500.

The file grew from 4.3 to 4.7 MB, and with three cores fully busy and the dashboard open it takes up to 75 MB of memory instead of about 35. To update, replace the file; your data stays as it is, and 0.6.1 can still read it.

## 0.6.1

**Two and a half times the page views on the same single core**, each still safely on disk before the reply.

| On a server, 1 core | 0.6.0 | 0.6.1 |
| --- | --- | --- |
| Page views taken in a second | about 3,000 | **about 7,500** |
| The same with the dashboard open | about 1,800 | **about 5,500** |
| Processor time for one view | 0.3 ms | **0.1 ms** |

- **How:** the program stopped doing the same work again for every view. The country list is unpacked once and kept, a view is read once instead of twice, and the list of 760 bots and agents is searched by first letters instead of from end to end.
- **Cloudflare gains too:** the Rust core takes in a view in 11 µs instead of 31.

The dashboard itself is as fast as before. With it open under full load, memory peaks at up to 38 MB, before at about 31.

## 0.6.0

**The first public version: visitor analytics for a small blog, without cookies, in your own Cloudflare account or on your own server.**

- **On Cloudflare:** it fits the free plan. 10,000 views a day use 10% of its daily requests.
- **On a Linux server:** one file, 4.3 MB for Intel and AMD, 3.8 MB for ARM. No database, no Node, no Docker. It rests at 5 MB of memory and takes about 3,000 page views a second on one core.
- **A year of 11.7 million events:** the 12-month dashboard in 0.8 s on one core. DuckDB needs 24 s on one core for the same answers, though it can answer any question and humble does part of this work in advance.
- **About 1,700 simulated crashes**, one at every step on the disk, with a kill, a power cut or a full disk: no confirmed view lost or counted twice.
- **AI agents have a list of their own** and are never counted as readers. Your own agent can ask for the numbers over MCP.

There is no npm package yet, and on Cloudflare no backup outside your account, only an export.
