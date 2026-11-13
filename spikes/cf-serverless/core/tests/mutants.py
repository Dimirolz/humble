#!/usr/bin/env python3
"""Mutation check: each mutant is applied to a scratch copy of the spike, built (o3), and run through
  - the Node differential against Go v3 via scripts/core-diff.ts and `cforacle compare`: random 320
    with rollups (default N/M) and scan-only (tiny N/M: multi-shard days), boundary 400 and coverage
    256 with a 2500-event log tail, and random 320 with crash injection and two racing engines;
  - byte identity of every core call against a reference core (dual.ts), when given (v0.1 cores only: the
    v0.2 segment format differs from v0.1 by design);
  - cargo test.
A mutant is caught when any of them fails.
  HB_DATA=dir HB_ORACLE=cforacle [HB_REF_WASM=zig.wasm] [HB_WORK=dir] python3 mutants.py [name...]
HB_DATA holds ev20k.jsonl (cforacle events -rows 20000), qv.json/expv.json (scripts/v1-ref.mjs gen/expect), qp.json/expp.json (props_queries.py q320.json 300 5), q320.json/exp.json (cforacle queries -n 320
-seed 1; cforacle oracle), qb400.json/expb.json (boundary_queries.py), qc.json/expc.json
(coverage_queries.py), qf.json/expf.json (filter_queries.py q320.json exp.json 400 7)."""
import json, os, shutil, subprocess, sys, time
SPIKE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W = os.environ.get("HB_WORK", "/tmp/hb-mutants")
D = os.environ["HB_DATA"]
ORACLE = os.environ["HB_ORACLE"]
REF = os.environ.get("HB_REF_WASM")
# HB_TS_ONLY=1: only the mutants of TS files, no core build (the committed hbcore.wasm), only the DO/v1 runs
# (an container without Rust; the core is unchanged)
TS_ONLY = os.environ.get("HB_TS_ONLY") == "1"
TESTS = os.path.dirname(os.path.abspath(__file__))
os.makedirs(W, exist_ok=True)
M = [
 ("session-gap-ge", "day.rs", "d.ts[r] - d.ts[r - 1] > event::GAP_US", "d.ts[r] - d.ts[r - 1] >= event::GAP_US"),
 ("session-dur-plus1", "day.rs", "d.sess_dur[s] = d.ts[r1 - 1] - d.ts[r0];", "d.sess_dur[s] = d.ts[r1 - 1] - d.ts[r0] + 1;"),
 ("suffix-uses-umin", "rollup.rs", "r.suf[k - 1] = r.suf[k] + umax[k - 1];", "r.suf[k - 1] = r.suf[k] + umin[k - 1];"),
 ("piece-full-or", "query.rs", "full: lo == d0 && hi == d0.wrapping_add(DAY_US)", "full: lo == d0 || hi == d0.wrapping_add(DAY_US)"),
 ("scan-hi-inclusive", "query.rs", "d.ts[r] >= p.hi", "d.ts[r] > p.hi"),
 ("tz-span-end-inclusive", "query.rs", "if ts < s.end {", "if ts <= s.end {"),
 ("week-starts-tuesday", "query.rs", "let mon = -3 * DAY_US;", "let mon = -2 * DAY_US;"),
 ("slot-bucket-split-unchecked", "query.rs", "            if c.bucket(t1) != b {\n                return None;\n            }\n", ""),
 ("scan-bounce-le1", "query.rs", "x.bnc += (d.sess_pv[s] == 1) as i64;\n                        x.dur += d.sess_dur[s];\n                    }\n                } else {\n                    x.ev += 1;\n                }\n            }\n        }\n    }\n    acc.scanned_rows", "x.bnc += (d.sess_pv[s] <= 2) as i64;\n                        x.dur += d.sess_dur[s];\n                    }\n                } else {\n                    x.ev += 1;\n                }\n            }\n        }\n    }\n    acc.scanned_rows"),
 ("scan-visitor-no-dedup", "query.rs", "                    if last_u[g] != u as u32 {\n                        last_u[g] = u as u32;", "                    if true {\n                        last_u[g] = u as u32;"),
 ("table-all-any-filter", "query.rs", "if c.filters.iter().all(|f| matches(f, k))", "if c.filters.iter().any(|f| matches(f, k)) || c.filters.is_empty()"),
 ("unpack-shift", "enc.rs", ">> (bit % 8);", ">> (bit & 3);"),
 ("ingest-internal-referral", "ingest.rs", "if *rh != *strs[dim::HOST] {", "if *rh == *strs[dim::HOST] {"),
 ("ts-delta-base", "day.rs", "let prev = if r == r0 { day0 } else { d.ts[r - 1] };", "let prev = if r == r0 { day0 + 1 } else { d.ts[r - 1] };"),
 ("order-tiebreak-desc", "query.rs", ".then_with(|| x.key.cmp(&y.key))", ".then_with(|| y.key.cmp(&x.key))"),
 ("limit-off-by-one", "query.rs", "rows.truncate(c.limit);", "rows.truncate(c.limit + 1);"),
 ("mask-keeps-bounces", "query.rs", "        m.ses = 0;\n        m.bnc = 0;", "        m.ses = 0;"),
 ("keep-empty-groups", "query.rs", "    acc.by_key.retain(|_, m| *m != Metrics::default());", ""),
 ("merge-ignores-day", "api.rs", "e.site == site && event::day_of(e.ts) == sh.day", "e.site == site"),
 ("in-range-to-exclusive", "api.rs", "day <= event::day_of(c.to - 1)", "day <= event::day_of(c.to)"),
 ("slot-pre-index", "query.rs", "let mut m = if run.s0 == 0 { r.pre[run.s1] } else { r.suf[run.s0] };", "let mut m = if run.s0 == 0 { r.pre[run.s1.saturating_sub(1)] } else { r.suf[run.s0] };"),
 ("entry-is-exit", "day.rs", "                        if d.sess_pv[s] == 0 {\n                            d.sess_entry[s] = c;\n                        }\n", "                        d.sess_entry[s] = c;\n"),
 # v0.2: LSM merge, visitor shards, additivity, rollup fast paths, scheduler and storage (TS paths are spike-relative)
 ("merge-shard-hi-inclusive", "merge.rs", "lower_bound(d, hi));", "lower_bound(d, hi + 1));"),
 ("merge-same-visitor-split", "merge.rs", "            if *id2 != id {\n                break;", "            if true {\n                break;"),
 ("merge-rows-unsorted", "merge.rs", "        rows.sort_unstable();\n        out.user_start", "        out.user_start"),
 ("additive-unsealed-parts", "query.rs", "(self.sealed || self.nseg == 1)", "(self.sealed || self.nseg >= 1)"),
 ("rollup-per-user-ses-1", "rollup.rs", "                x.ses += a.u_ses[u];", "                x.ses += 1;"),
 ("plan-overlap-misses-edge", "src/core/engine.ts", "const over = (g: Seg) => ranges.filter(([lo, hi]) => lo < g.hi && g.lo < hi);", "const over = (g: Seg) => ranges.filter(([lo, hi]) => lo <= g.lo && g.hi <= hi);"),
 ("commit-no-cas", "src/adapters/memory/storage.ts", "    if ((this.state?.version ?? 0) !== expected) return false;\n", ""),
 ("snapshot-tail-ignores-logpos", "src/adapters/memory/storage.ts", "const s = Math.max((state?.body.logPos as number) ?? 0, afterId);", "const s = afterId;"),
 ("l0-trim-too-far", "src/core/engine.ts", "    await this.st.trimLog(pos, nowUs);", "    await this.st.trimLog((pos as number) + 1, nowUs);"),
 ("day-rollup-overwrites", "rollup.rs", "                    m += tb.m[at[i]];", "                    m = tb.m[at[i]];"),
 ("day-rollup-never-stale", "src/core/engine.ts", "return shards.reduce((a, g) => a + g.n, 0) === r.n ? r : null;", "return r;"): filter-set blocks (fx.rs, query.rs fx_block/apply_fx)
 ("fx-piece-gt", "query.rs", "let piece = ((d.ts[r] - day0) / SLOT_US >= k as i64) as usize;", "let piece = ((d.ts[r] - day0) / SLOT_US > k as i64) as usize;"),
 ("fx-entry-uses-exit", "query.rs", "                        DimRef::Entry if !al[d.sess_entry[s] as usize] => continue 'sess,", "                        DimRef::Entry if !al[d.sess_exit[s] as usize] => continue 'sess,"),
 ("fx-shards-share-user-ids", "query.rs", "ub = ub.checked_add(d.nusers).ok_or(Error::BadQuery)?;", "ub = ub.checked_add(0).ok_or(Error::BadQuery)?;"),
 ("fx-p0-is-p1", "query.rs", "        Sel::P0 => pm.p[0],\n        Sel::P1 => pm.p[1],\n    };\n    let check", "        Sel::P0 => pm.p[1],\n        Sel::P1 => pm.p[1],\n    };\n    let check"),
 ("fx-session-per-row", "query.rs", "            if a.ls[slot] != s {", "            if true {"),
 ("fx-row-filter-break", "query.rs", "                            if !al[d.code(x, r, u) as usize] {\n                                continue 'row;", "                            if !al[d.code(x, r, u) as usize] {\n                                continue 'sess;"),
 ("fx-pm-tag-swapped", "fx.rs", "        0 => PM { w, p: [w, z] },\n        1 => PM { w, p: [z, w] },", "        0 => PM { w, p: [z, w] },\n        1 => PM { w, p: [w, z] },"),
 ("fx-open-tail-other-days", "api.rs", ".filter(|e| e.site == c.site && event::day_of(e.ts) == dayn)", ".filter(|e| e.site == c.site)"),
 ("fx-open-no-tail", "api.rs", "        if !tevs.is_empty() {\n            ds.push(day::build(c.site, dayn, &tevs)?);", "        if false {\n            ds.push(day::build(c.site, dayn, &tevs)?);"),
 ("fx-open-skips-merge-queries", "api.rs", "            if mq.is_empty() {\n                continue;", "            if true {\n                continue;"): queries in the DO (src/core/serve.ts), the DO's block cache (fxc), etags
 ("fxc-no-segs-check", "src/adapters/do/storage.ts", "if (rows.length && rows[0].segs === segs) {", "if (rows.length) {"),
 ("fxc-no-evict", "src/adapters/do/storage.ts", "        if (site === this.site) this.fxcEvict(day, new Set(d.segs.map((g) => g.k)));\n", ""),
 ("fxc-key-no-k", "src/core/fx.ts", "const f = it.k + \"|\" + JSON.stringify(it.filters);", "const f = JSON.stringify(it.filters);"),
 ("fxc-open-stored", "src/core/fx.ts", "return { key: `o${it.open.logPos}:${it.open.upTo ?? \"\"}|${f}`, segs, sealed: false };", "return { key: f, segs, sealed: true };"),
 ("etag-ignores-tail", "src/core/serve.ts", "  parts.push(`t${n}:${last}`);", "  parts.push(`t`);"),
 ("etag-ignores-segments", "src/core/serve.ts", "parts.push(r.day + \":\" + r.segs.map((g) => g.k.slice(g.k.lastIndexOf(\"/\") + 1)).join(\",\"));", "parts.push(String(r.day));"),
 ("yield-drops-last-group", "src/core/fx.ts", "  if (cur.length) groups.push(cur);\n  for (let gi", "  for (let gi"),
 ("serve-same-for-all", "src/core/serve.ts", ".filter((i) => !o.have || o.have[i] !== etags[i]);", ".filter((i) => !o.have);"),
 # the dashboard API v1
 ("v1-prev-no-clip", "src/core/v1.ts", "from > today ? prevFromUs : Math.min(fromUs, localMidnight(addDays(today, -days), tz) + elapsed);", "from > today ? prevFromUs : fromUs;"),
 ("v1-prev-series-clipped", "src/core/v1.ts", "id: \"prevSeries\", from: r.prevFromUs, to: r.fromUs,", "id: \"prevSeries\", from: r.prevFromUs, to: r.prevClipUs,"),
 ("v1-search-case", "src/core/v1.ts", "rs = rs.filter((r) => String(r.key).toLowerCase().includes(s));", "rs = rs.filter((r) => String(r.key).includes(search));"),
 ("v1-event-empty-kept", "src/core/v1.ts", "let rs = dim === \"event_name\" ? rows.filter((r) => r.key !== \"\") : rows;", "let rs = rows;"),
 ("v1-total-is-page", "src/core/v1.ts", "total: rs.length };", "total: Math.min(rs.length, limit) };"),
 ("v1-hour-to-day", "src/core/v1.ts", "const k = String(r.key).slice(0, g === \"hour\" ? 13 : 10);", "const k = String(r.key).slice(0, 10);"),
 ("v1-midnight-one-pass", "src/core/v1.ts", "  t = base - offsetMs(tz, t);\n", ""),
 ("v1-list-unfiltered", "src/core/v1.ts", "const base = { site, tz, filters: coreFilters(x.q.filters) };", "const base = { site, tz, filters: [] as any[] };"): periods, buckets, channels, export
 ("v1-12mo-from-12", "src/core/v1.ts", "case \"12mo\": from = monthStart(today, -11); break;", "case \"12mo\": from = monthStart(today, -12); break;"),
 ("v1-yesterday-is-today", "src/core/v1.ts", "case \"yesterday\": from = to = addDays(today, -1); break;", "case \"yesterday\": from = today; break;"),
 ("v1-all-from-today", "src/core/v1.ts", "case \"all\": from = first && first < today ?", "case \"all\": from = first && first > today ?"),
 ("v1-week-sunday", "src/core/v1.ts", "getUTCDay() === 1 : d.endsWith(\"-01\"));", "getUTCDay() === 0 : d.endsWith(\"-01\"));"),
 ("v1-month-cut-02", "src/core/v1.ts", "getUTCDay() === 1 : d.endsWith(\"-01\"));", "getUTCDay() === 1 : d.endsWith(\"-02\"));"),
 ("v1-bucket-last-day-lost", "src/core/v1.ts", "for (let i = a; i < b; i++) {", "for (let i = a; i < b - 1; i++) {"),
 ("v1-auto-week-at-31", "src/core/v1.ts", "days === 1 ? \"hour\" : days <= 62 ? \"day\"", "days === 1 ? \"hour\" : days <= 30 ? \"day\""),
 ("v1-gran-override-ignored", "src/core/v1.ts", "const granularity = q.granularity && rank(q.granularity) >= rank(finest(days)) ? q.granularity", "const granularity = false ? q.granularity"),
 ("v1-partial-past", "src/core/v1.ts", "const partial = to >= today;", "const partial = true;"),
 ("v1-custom-to-off", "src/core/v1.ts", "toUs = localMidnight(addDays(to, 1), tz)", "toUs = localMidnight(to, tz)"),
 ("v1-channel-second-pass-never", "src/core/v1.ts", "second: (rows) => (rows[mediumAt].some((x: any) => x.key !== \"\")", "second: (rows) => (false"),
 ("ch-medium-ignored", "src/core/channels.ts", "for (const r of mediums) if (r.key !== \"\") add(", "for (const r of []) if (r.key !== \"\") add("),
 ("ch-direct-not-clamped", "src/core/channels.ts", "visitors: Math.max(0, totals.visitors - v)", "visitors: totals.visitors"),
 ("ch-search-before-ai", "src/core/channels.ts", "  if (inList(h, AI)) return \"AI assistants\";\n", ""),
 ("ch-subdomain-ignored", "src/core/channels.ts", "list.some((d) => h === d || h.endsWith(\".\" + d))", "list.some((d) => h === d)"),
 ("ch-order-name-desc", "src/core/channels.ts", "b.visitors - a.visitors || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);", "b.visitors - a.visitors || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);"),
 ("export-tail-skipped", "src/core/export.ts", "for (const t of snap.tail as LogRecord[]) if (", "for (const t of [] as LogRecord[]) if ("),
 ("export-day-utc", "src/adapters/do/sitelog.ts", "exportEvents(this.core, this.st, site, localMidnight(req.day, tz), localMidnight(addDays(req.day, 1), tz))", "exportEvents(this.core, this.st, site, localMidnight(req.day, \"UTC\"), localMidnight(addDays(req.day, 1), \"UTC\"))"),
 ("export-zigzag", "src/core/export.ts", "const ts = z % 2 === 0 ? z / 2 : -(z + 1) / 2;", "const ts = z;"),
 ("v1-same-for-any-etag", "src/core/serve.ts", "all !== undefined && all === o.combined!.haveAll ?", "all !== undefined && !!o.combined!.haveAll ?"),
 ("per-user-never", "day.rs", "codes[r0 + 1..r1].iter().all(|&c| c == codes[r0])", "false && codes[r0 + 1..r1].iter().all(|&c| c == codes[r0])"),
 # v0.5 ingest: URL hygiene, bot rules, titles, raw props, side tables, the CF ASN rule
 ("hygiene-no-slash-merge", "ingest.rs", "while n > 1 && p[n - 1] == b'/' {", "while false && n > 1 && p[n - 1] == b'/' {"),
 ("hygiene-root-trimmed", "ingest.rs", "while n > 1 && p[n - 1] == b'/' {", "while n > 0 && p[n - 1] == b'/' {"),
 ("hygiene-keep-ignores-list", "ingest.rs", "if k.is_empty() || k.starts_with(b\"utm_\") || !keep.contains(&k) {", "if k.is_empty() || k.starts_with(b\"utm_\") {"),
 ("hygiene-keep-utm", "ingest.rs", "if k.is_empty() || k.starts_with(b\"utm_\") || !keep.contains(&k) {", "if k.is_empty() || !keep.contains(&k) {"),
 ("host-case-kept", "ingest.rs", "strs[dim::HOST] = lower(page.host);", "strs[dim::HOST] = Cow::Borrowed(page.host);"),
 ("nojs-off", "ingest.rs", "if !matches!(pl.s, Some(b\"mobile\" | b\"tablet\" | b\"desktop\" | b\"laptop\")) {", "if matches!(pl.s, Some(b\"none\")) {"),
 ("bot-no-prefix-rule", "ingest.rs", "if ua.is_empty() || !(ua.starts_with(b\"Mozilla/\") || ua.starts_with(b\"Opera/\")) {", "if ua.is_empty() {"),
 ("bot-needle-http", "ingest.rs", "b\"monitor\", b\"http\",", "b\"monitor\", b\"htttp\","),
 ("title-on-custom", "ingest.rs", "Some(t) if typ == event::TYPE_PAGEVIEW =>", "Some(t) =>"),
 ("title-not-collapsed", "ingest.rs", "            space = !out.is_empty();\n            continue;", "            space = false;\n            out.push(c);\n            continue;"),
 ("props-rollup", "query.rs", "        return RollupKind::None; // rollups have no props table (table 17 is entry_page)\n", ""),
 ("props-not-queryable", "query.rs", "        b\"exit_page\" => Some(DimRef::Exit),\n", "        b\"exit_page\" => Some(DimRef::Exit),\n        b\"props\" => None,\n"),
 ("side-not-written", "src/adapters/do/sitelog.ts", "    this.st.flushBatch(recs);\n    this.writeSide();", "    this.st.flushBatch(recs);"),
 ("title-etag-ignored", "src/adapters/do/sitelog.ts", "const suffix = tv ? \".t\" + tv : \"\";", "const suffix = \"\";"),
 ("title-written-always", "src/adapters/do/sitelog.ts", "    if (t.map.get(path) === title) return;\n", ""),
 ("drops-hour-slots", "src/adapters/do/storage.ts", "export const DROP_SLOT_US = 900_000_000;", "export const DROP_SLOT_US = 3_600_000_000;"),
 ("drops-old-slots-lost", "src/adapters/do/sitelog.ts", "if (a < this.dropFrom) for", "if (false) for"),
 ("drops-bad-kept", "src/adapters/do/sitelog.ts", "|| n <= 0) continue;", "|| n < 0) continue;"),
 ("asn-strict-default", "src/adapters/cloudflare/bots.ts", "return v === \"off\" || v === \"strict\" ? v : \"cloud\";", "return v === \"off\" ? v : \"strict\";"),
 ("asn-relay-in-hosting", "src/adapters/cloudflare/bots.ts", "  46562, // Performive\n", "  46562, // Performive\n  13335,\n"),
 ("link-list-no-event-filter", "src/core/v1.ts", "const filters = [...coreFilters(x.q), { dim: \"event_name\", op: \"eq\", values: [name] }];", "const filters = coreFilters(x.q);"),
]
def sh(cmd, **kw):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, **kw)
# HB_FAST=1: stop a mutant's checks at the first failure (caught is caught; an escape still runs
# everything). HB_SHARD=i/n: this process takes every n-th mutant (two processes, two HB_WORK dirs).
FAST = os.environ.get("HB_FAST") == "1"
SHARD = tuple(map(int, os.environ["HB_SHARD"].split("/"))) if os.environ.get("HB_SHARD") else (0, 1)
class Caught(Exception): pass
class Out(list):
    def append(self, x):
        super().append(x)
        if FAST: raise Caught()
def run_diff(spike):
    out = Out()
    try:
        return run_diff_(spike, out)
    except Caught:
        return list(out)
def run_diff_(spike, out):
    for qf, exp, extra in ([] if TS_ONLY else [("q320", "exp", ""), ("q320", "exp", "--no-rollups --part 20 --merge 50 --fanout 2"), ("qb400", "expb", "--tail 2500 --part 20 --merge 50 --fanout 2"),
                           ("qc", "expc", "--tail 2500 --part 7 --merge 30 --fanout 3"),
                           ("qf", "expf", ""), ("qf", "expf", "--tail 2500 --part 7 --merge 30 --fanout 3"),
                           # without filter-set blocks: the scan and merge paths they replace stay covered
                           ("q320", "exp", "--no-fx --no-rollups --part 20 --merge 50 --fanout 2"), ("qb400", "expb", "--no-fx --tail 2500 --part 20 --merge 50 --fanout 2"),
                           ("qf", "expf", "--no-fx --tail 2500 --part 7 --merge 30 --fanout 3"), ("q320", "exp", "--race --crash 0.05 --seed 3 --part 20 --merge 50 --fanout 2 --tail 300")]):
        r = sh(f"cd {spike} && timeout 300 node scripts/core-diff.ts {D}/ev20k.jsonl {D}/{qf}.json {W}/out.json {extra}")
        if r.returncode != 0:
            out.append(f"{qf}{extra}: crash {r.stderr.strip().splitlines()[-1][:120] if r.stderr.strip() else ''}"); continue
        c = sh(f"{ORACLE} compare {D}/{exp}.json {W}/out.json")
        last = c.stdout.strip().splitlines()[-1]
        if c.returncode != 0: out.append(f"{qf}{extra}: {last}")
    # the DO query path: SiteLog.query over node:sqlite, the block cache, etags
    for qf, exp, extra in [("qf", "expf", "--late 200 --mid 0.3 --yield-events 300 --tail 2500 --tail-steps 5 --chunk 4096 --part 7 --merge 30 --fanout 3"),
                           ("q320", "exp", "--mid 0.3 --late 200 --tail 300 --part 20 --merge 50 --fanout 2"),
                           # a cold query yields while late events re-seal its days: the stale blocks it stores must never be served
                           ("qb400", "expb", "--late 300 --race-query 0.5 --yield-events 1 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2")]:
        r = sh(f"cd {spike} && timeout 300 node scripts/do-diff.ts {D}/ev20k.jsonl {D}/{qf}.json {W}/out.json --fx do {extra}")
        if r.returncode != 0:
            out.append(f"do {qf}{extra}: crash {r.stderr.strip().splitlines()[-1][:160] if r.stderr.strip() else ''}"); continue
        c = sh(f"{ORACLE} compare {D}/{exp}.json {W}/out.json")
        if c.returncode != 0: out.append(f"do {qf}{extra}: {c.stdout.strip().splitlines()[-1]}")
    # the dashboard API v1: its 400 cases in the object (expected: Go v3 through scripts/v1-ref.mjs)
    for extra in ["", "--late 300 --mid 0.3 --tail 2500 --tail-steps 3 --part 20 --merge 50 --fanout 2"]:
        r = sh(f"cd {spike} && timeout 300 node scripts/do-diff.ts {D}/ev20k.jsonl {D}/q320.json {W}/out.json --fx do --v1 {D}/qv.json --v1-out {W}/v1.json --export 12 {extra}")
        if r.returncode != 0:
            out.append(f"v1 {extra}: crash {r.stderr.strip().splitlines()[-1][:160] if r.stderr.strip() else ''}"); continue
        c = sh(f"cd {spike} && node scripts/v1-ref.mjs compare {D}/qv.json {D}/expv.json {W}/v1.json")
        if c.returncode != 0: out.append(f"v1 {extra}: {c.stdout.strip()[:200]}")
    # raw props (the link lists' core query): rollups/blocks must step aside, the scan answers
    for extra in ["", "--tail 2500 --part 20 --merge 50 --fanout 2"]:
        r = sh(f"cd {spike} && timeout 300 node scripts/core-diff.ts {D}/ev20k.jsonl {D}/qp.json {W}/out.json {extra}")
        if r.returncode != 0:
            out.append(f"qp{extra}: crash"); continue
        c = sh(f"{ORACLE} compare {D}/expp.json {W}/out.json")
        if c.returncode != 0: out.append(f"qp{extra}: {c.stdout.strip().splitlines()[-1]}")
    # v0.5 side tables, bot reasons, link lists, the ASN rule (scripts/side-test.ts)
    r = sh(f"cd {spike} && timeout 120 node scripts/side-test.ts")
    if r.returncode != 0: out.append("side-test: " + (r.stderr.strip().splitlines() or ["crash"])[0][:160])
    if REF:
        r = sh(f"cd {spike} && timeout 300 node {TESTS}/dual.ts {spike} {REF} {spike}/core/hbcore.wasm {D}/ev20k.jsonl {D}/q320.json 0")
        fin = [l for l in r.stdout.splitlines() if l.startswith("final ")]
        if r.returncode != 0 or not fin or '"diff":0}' not in fin[0]: out.append("dual-vs-ref: " + (fin[0] if fin else "crash"))
    if not TS_ONLY:
        r = sh(f"cd {spike}/core && CARGO_TARGET_DIR={W}/target cargo test -q -p hbcore 2>&1 | tail -3")
        if "test result: ok" not in r.stdout or "FAILED" in r.stdout: out.append("cargo-test: fail")
    return out
only = sys.argv[1:]
# every pattern must still match exactly once before hours of builds start (a stale one used to stop the run midway)
if TS_ONLY: M = [m for m in M if "/" in m[1]]
for name, f, a, b in M:
    if only and name not in only: continue
    p = f"{SPIKE}/{f}" if "/" in f else f"{SPIKE}/core/hbcore/src/{f}"
    n = open(p).read().count(a)
    if n != 1: sys.exit(f"mutant {name}: its pattern occurs {n} times in {f}")
res = []
for i, (name, f, a, b) in enumerate([("baseline", None, None, None)] + M):
    if only and name not in only: continue
    if name != "baseline" and (i - 1) % SHARD[1] != SHARD[0]: continue
    spike = f"{W}/spike"
    shutil.rmtree(spike, ignore_errors=True)
    os.makedirs(spike)
    for x in ["src", "scripts", "core"]:  # core/target is skipped; builds share HB_WORK/target
        shutil.copytree(f"{SPIKE}/{x}", f"{spike}/{x}", ignore=shutil.ignore_patterns("target"))
    os.symlink(f"{SPIKE}/node_modules", f"{spike}/node_modules")
    shutil.copy(f"{SPIKE}/package.json", spike)
    sh(f"find {spike}/core -type f -exec touch {{}} +")
    if f:
        p = f"{spike}/{f}" if "/" in f else f"{spike}/core/hbcore/src/{f}"
        s = open(p).read()
        assert s.count(a) == 1, (name, s.count(a))
        open(p, "w").write(s.replace(a, b))
    t0 = time.time()
    r = sh("true") if TS_ONLY else sh(f"cd {spike}/core && CARGO_TARGET_DIR={W}/target VARIANT=o3 NO_NATIVE=1 ./build.sh")
    if r.returncode != 0:
        res.append((name, "build-fail", r.stderr[-300:])); print(res[-1], flush=True); continue
    fails = run_diff(spike)
    caught = bool(fails)
    res.append((name, "CAUGHT" if caught else "escaped", "; ".join(fails)[:300]))
    print(res[-1], f"{time.time()-t0:.0f}s", flush=True)
json.dump(res, open(f"{W}/result.json", "w"), indent=1)
m = [x for x in res if x[0] != "baseline"]
print("caught", sum(1 for x in m if x[1] == "CAUGHT"), "of", len(m))
