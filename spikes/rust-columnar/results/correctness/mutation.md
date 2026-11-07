# Mutation testing (Rust port)

`MUT_FIRST=1 scripts/mutation.py`: one mutant at a time on a scratch copy; mechanisms in order unit (lib + logflip + fuzz loops + escape tests), diff (5-seed three-way differential), kill9 (20-iteration crash loop), powerloss (120 seeds); stop at the first that notices. A mutants are Go v3's 66, translated line for line; B mutants are bugs in the Stage B code, run with the B features. Baselines (no mutation, A and B features) pass every mechanism.

## A (Go's 66): 64/64 caught (2 equivalent), round 1: 57/64

first mechanism (order unit, diff, kill9, powerloss; kill9 caught none of the mutants that unit and diff missed; those went to powerloss): diff 39, unit 15, powerloss 9, equivalent 2, compiler 1

round-1 survivors (each was caught in Go by a Go unit test the port had not ported; ported in `store/tests/escape.rs` and `enc.rs::sparse_decode_matches`, then caught by unit): dst-first-offset, no-part-crc-v3, spill-size-unchecked, gc-no-trailer, sparse-base, sparse-no-validate, sparse-remap-all

## B (Stage B code): 12/12 caught (0 equivalent), round 1: 11/12

first mechanism: diff 6, unit 6

round-1 survivor: b-mmap-crc (the mmap copy of the part CRC check; no test corrupted a part until the port of Go's TestCorruptPartIsDetectedAndRepaired, which then caught it)

## Every mutant

| mutant | what | B | first caught by |
|---|---|---|---|
| wal-no-fsync | acked without fsync |  | powerloss |
| atomic-no-file-fsync | manifest/segments renamed before their data is durable |  | powerloss |
| atomic-no-dirsync | rename not made durable |  | powerloss |
| part-no-fsync | part renamed before its data is durable |  | powerloss |
| parts-no-dirsync | part names not durable before the manifest |  | powerloss |
| seg-no-dirsync | new log segment name not durable |  | powerloss |
| no-torn-truncate | recovery appends after a torn tail |  | powerloss |
| watermark-off-by-one | compaction cut off by one LSN |  | diff |
| tail-not-trimmed | compacted rows stay in the tail: double count |  | diff |
| compress-active | active segment compressed and removed |  | diff |
| tomb-not-replayed | delete forgotten after restart |  | diff |
| gc-ignores-lsn | log GC also removes events newer than the tombstone |  | powerloss |
| no-frame-crc | log frame CRC not checked |  | unit |
| no-lock-ondurable | tail published without the lock |  | compiler (the tail lives inside the RwLock: without the write guard there is no &mut Inner to publish to) |
| reader-no-ref | reader does not pin its snapshot |  | equivalent (Rust-only: every View holds an Arc<Part> (open file and all), so the snapshot handle pins nothing extra) |
| gap-off-by-one | session gap boundary |  | diff |
| stitch-gap-off-by-one | cross-midnight gap boundary |  | diff |
| stitch-entry-not-kept | empty first fragment loses the entry page |  | diff |
| chain-double-count | crossing session counted once per day |  | diff |
| merge-tie | equal timestamps reordered by the tail merge |  | diff |
| exit-from-first | exit page of a fragment is its first page |  | diff |
| bucket-utc | buckets in UTC instead of local time |  | unit |
| week-start | weeks start on Sunday |  | diff |
| contains-as-prefix | contains behaves as prefix |  | diff |
| union-no-dedupe | visitors not deduplicated across days |  | diff |
| funnel-chain-reset | funnel state lost across midnight |  | diff |
| retention-utc-week | retention weeks in UTC |  | diff |
| rebuild-ignores-tomb-v3 | rebuild resurrects deleted events |  | diff |
| rebuild-tomb-ignores-lsn | rebuild also drops events newer than the tombstone |  | diff |
| spill-order | spilled frames replayed after the buffered ones: LSN order lost |  | diff |
| spill-keeps-buffer | spilled buffer not dropped: events twice |  | diff |
| spill-overwrites | second spill of a day truncates the first |  | diff |
| tmp-not-cleared | spill files of an interrupted rebuild stay forever |  | powerloss |
| mark-claims-too-much | mark claims the batch it is in as durable |  | diff (commits are serialized on the WAL thread, so self.synced is always lsn-1 when a batch starts) |
| no-mark-proof | mid-segment flip treated as a torn tail |  | unit |
| no-close-mark | clean shutdown leaves the final batch unprotected |  | unit |
| refuse-after-mutating | watermark refusal comes after the truncate |  | unit |
| scrub-ignores-crc | scrub accepts a damaged compressed segment |  | unit |
| unpack-base | multi-value unpack forgets the base |  | unit |
| unpack-advance | multi-value unpack advances one value short |  | unit |
| select-keeps-all | filter selection keeps every row |  | diff |
| refine-noop | second filter ignored |  | diff |
| sel-frag-boundary | selected rows of the next fragment counted in this one |  | diff |
| block-first-frag | fragment numbers restart in every block: chains land on wrong sessions |  | diff |
| dense-index-collapse | two users share a dense number |  | diff |
| rollup-edge-in-counters | edge fragments folded into session counters: chains double count |  | diff |
| rollup-chain-ignored | rollup counts a chained edge fragment as its own session |  | diff |
| rollup-entry-no-override | rollup ignores the chain's entry page |  | diff |
| rollup-partial-day | rollup answers a day the range only partly covers |  | equivalent (scan_view calls rollup_view only for whole days; the guard inside is a second copy) |
| rollup-cross-filter | filter on another dimension ignored |  | diff |
| rollup-many-values | single group over several filter values double counts |  | diff |
| rollup-filter-unapplied | allowed values ignored when grouping by the filter's dimension |  | diff |
| rollup-bucket-split | time bucket rollup on a day two buckets share |  | diff |
| rollup-gmap-ignored | rollup users not mapped to dense numbers |  | diff |
| rollup-custom-as-visitor | custom events add visitors |  | diff |
| rollup-frag-events | entry rollup loses custom events |  | diff |
| rollup-metric-touch | group appears though the asked metrics do not see it |  | diff |
| rollup-delta | user lists decoded without deltas |  | diff |
| rollup-counter-swap | bounces and sessions swapped |  | diff |
| b-bucket-stale | bucket cache only invalidated going backwards: later rows keep an old bucket | B | diff |
| b-pick-arm | kernel picked for row groups with visitors does not count visitors | B | diff |
| b-kernel-range | time-range check compiled out of partial days | B | diff |
| b-kernel-bounce | kernel counts every session as a bounce | B | diff |
| b-kernel-chain | kernel ignores cross-midnight chains | B | diff |
| b-kernel-sel-boundary | kernel: selected rows of the next fragment counted in this one | B | diff |
| b-avx2-base | AVX2 unpack forgets the base | B | unit |
| b-avx2-shift | AVX2 shift table off by one bit | B | unit |
| b-avx2-lane | AVX2 upper lane starts at the rounded-up byte | B | unit |
| b-widths-per | per-width unpack takes values past the 57 bits a shifted load holds | B | unit |
| b-mmap-zstd-raw | mapped zstd sections returned undecompressed | B | unit |
| dst-first-offset | bucket uses the day's first offset across a DST change |  | unit |
| no-part-crc-v3 | v3 section CRC not checked |  | unit |
| spill-size-unchecked | short spill file not noticed |  | unit |
| gc-no-trailer | log GC rewrites a segment with no trailer checksum |  | unit |
| sparse-base | sparse decode forgets the base |  | unit |
| sparse-no-validate | sparse decode returns no maximum, bad codes reach a table |  | unit |
| sparse-remap-all | prop group remaps rows that were not decoded |  | unit |
| b-mmap-crc | mapped sections not checksummed | B | unit |
