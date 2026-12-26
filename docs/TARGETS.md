# One core, several targets

The product is a core without a host and thin targets around it. The Rust core (`core/app` on top of `core/hbcore` and `core/rules`) has
one target so far, the program for a VPS (`targets/vps`). The Cloudflare version runs its own TypeScript program
(`src/`). It shares `core/hbcore` and `core/rules`, so what a hit is and which channel it came from is written once;
`targets/vps/test/diff.mjs` keeps the rest giving the same answers.

## What the core does
Everything that must be the same everywhere: access rules and keys, the dashboard API, MCP, raw files, sorting hits
into people, bots and AI agents, channels, titles, chart notes, visitor ids and their daily salts, the queries, and when
and how the log becomes compressed segments. It has no file, socket, clock, thread or random source in it, and also builds for
`wasm32-unknown-unknown` with no imports.

A request or a compaction step is a `Job`: a value that asks for a batch of storage operations and goes on with the
answers. The host runs them any way it likes, blocking or not. See `core/app/src/store.rs`; that file is the contract.

## What a target supplies
- **Requests:** HTTP in and out as `http::Req` and `http::Resp`, the visitor's address, country, city, and whether the
  address is a bot network's. The dashboard and the tracker as static files.
- **An `Env` per call:** the time, 32 random bytes, the settings, a few words for error messages, and a cache. The cache may
  be empty every time: it only holds what is derived from stored bytes that never change.
- **Threads, if it has any:** `Env.crew`. The core says which pieces of a question may be done at once and how many threads
  they are worth; the target runs them. The default, `Alone`, does one after the other, and the answers are the same to the
  byte (`core/app/tests/parallel.rs`). See `core/app/src/crew.rs`.
- **Storage:** for each site a log (`Append`), a manifest replaced only if nobody else did (`Commit`, which also forgets the
  log before it), and both read as of one moment (`Snapshot`). Objects that never change (`Put`, `Read` with
  ranges, `Delete`, `List`). Small documents with compare-and-swap (`Doc`, `Swap`).
- **Time:** `Site::tick` until it returns nothing, about once a minute or more often. `drop_salts` a few times a day: a finished day
  keeps its visitors' ids until its salt is deleted. `gc` now and then.

Any number of writers may work at once. A step that loses the compare-and-swap is dropped and done again from the new
state. An operation that fails may still have happened. `core/app/tests/stateless.rs` holds the core to this: many instances with empty
memories, one operation at a time in random order, errors and stopped instances. The most a request needs there is
2 round trips for a page view and 3 for the dashboard (4 with an agent's token; one more for a day's first view).

What only one process can do belongs to its target: the VPS keeps the log's tail in memory, writes all waiting views with one
fsync, and counts equal bot hits as one record. It also runs a question on the cores that are free: `Gate` in
`targets/vps/src/host.rs` is a semaphore with one permit per core, and a page view being processed counts as a core in
use. A view that waits for the disk holds neither a core nor a thread.

## A Postgres target for stateless functions
Not built. It would need:
- Three tables: `log(site, id, kind, data)`, `manifest(site, version, body)` and `blob(key, version, data, stored_at)`.
  Large objects could go to a blob store instead.
- `Commit`: one transaction with `UPDATE manifest … WHERE version = $1`, then `DELETE FROM log WHERE id <= $2`.
- A cron job that calls `tick`, and a function that hosts the Wasm module and steps its jobs.

What would be hard:
- **The order of the log.** A sequence hands out ids before their transactions commit, so a commit up to id 10 could forget
  id 9, which nobody had seen yet. `Append` needs a lock per site (`pg_advisory_xact_lock`), or `Snapshot` must stop at
  the oldest open transaction.
- **A page view costs a read and a write in the database.** Nothing groups the views of separate instances. The database
  never sleeps while a blog has readers, which matters where it is billed by the hour.
- **The log's tail is read again.** Every dashboard request reads up to 2,000 log records and the month's tables again.
- **Deleting a salt for good.** Postgres keeps old rows until a vacuum, and backups keep them longer. The promise that
  old visitor ids cannot be linked again depends on the backup's retention.
- **Cron on free plans may run once a day.** Then a request has to do the compaction steps too.
