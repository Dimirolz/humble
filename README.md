# humble

Simple visitor analytics for a small blog. No cookies, free, and it runs in your own Cloudflare account or on your own
server.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <source media="(max-width: 600px)" srcset="docs/dashboard-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-wide-dark.png">
  <img src="docs/dashboard-wide-light.png" alt="Bread Notes had 2,561 visitors in 30 days. Two notes mark busy days on the chart.">
</picture>

*Invented numbers.*

See it live: [the dashboard of dimailin.com](https://dimailin.com/_a/), a small real blog.

## Install

There is no npm package yet, so from a clone. You need Node 22.19+ and a Cloudflare account.

```sh
git clone https://github.com/Dimirolz/humble ~/humble
cd ~/humble && npm ci && npm run build
cd ~/my-blog    # your blog's folder
node ~/humble/cli/humble.mjs init
```

To look around first without Cloudflare, add `--local` to the last line.

**If your web server publishes the blog's folder as it is, run the last line in the folder above it.** Otherwise the keys
in `.humble/` would be public.

Have a server? humble also runs there as one 5 MB program, without Cloudflare: see [docs/VPS.md](docs/VPS.md).

## Under the hood

The engine is written from scratch in Rust and has no `unsafe` code. The server around it has some in one file, its
[memory allocator](targets/vps/src/alloc.rs). On a server there is no database underneath, only the program and a folder
of files.

| One CPU core, a million invented events | |
| --- | --- |
| Memory, idle / under full load with the dashboard open | 5 MB / under 40 MB |
| Page views taken in | about 9,000 a second (20,000 on three cores), each safely on disk before the reply |
| The 30-day dashboard | under 0.1 s the first time, then about 15 ms |
| On disk | about 20 bytes a view on a busy site; the browser's message about it takes 140 |

- A view first goes to the end of a log. Later the log is packed into columns: all pages together, all countries
  together, each value a number of a few bits.
- Rows are sorted by visitor, and visits are worked out while packing.
- Every finished day keeps its totals. A month is 30 small tables added up, not a million rows read again. A
  visitor gets a new id every day, so a month's visitors are a plain sum (someone who comes on three days counts as three).
- The tests stop it at every single step on the disk, with a kill, a power cut and a full disk (all simulated): about
  1,700 crashes, no confirmed view lost or counted twice.

**Against DuckDB 2.0**, a year of 11.7 million invented events, the same answers:

| | humble, 1 core | DuckDB, 1 core | DuckDB, 4 cores |
| --- | --- | --- | --- |
| Dashboard, 30 days | 0.13 s | 1.4 s | 0.6 s |
| Dashboard, 12 months | 0.6 s | 24 s | 5 s |
| Memory | 0.1 GB | 0.7 GB | 0.7 GB |

With four cores humble needs 0.3 s for the 12 months. With 100,000 events a year both need less than 0.2 s for either
question. The comparison favours humble: DuckDB can answer any question, humble only knows website visits and does part of
the work in advance. [How it works, and how to run this yourself](docs/ENGINE.md).

## More

- [Installing, updating and removing](docs/INSTALL.md)
- [What is stored, and the limits](docs/DATA.md). There is no backup outside Cloudflare.
- [API](docs/API.md), [guide for agents](agent/llms.txt), [map of the code](AGENTS.md)

I made this for my own blog. No support; forks welcome. [MIT](LICENSE), with [parts by others](THIRD_PARTY_NOTICES.md).
