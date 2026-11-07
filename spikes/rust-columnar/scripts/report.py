#!/usr/bin/env python3
"""Tables from bench.py's raw records (medians over repetitions).

  report.py [results.jsonl] [--b ENGINE] > results/final/tables.md
"""
import json, statistics, sys
from collections import defaultdict

argv = sys.argv[1:]
B = 'rsBnommappgo'
if '--b' in argv:
    i = argv.index('--b')
    B = argv[i + 1]
    del argv[i:i + 2]
RES = argv[0] if argv else '/tmp/runs/rbench/results.jsonl'
recs = [json.loads(l) for l in open(RES)]
by = {r['key']: r for r in recs}


def group(prefix):
    """key prefix -> {engine: [records over reps]} for keys prefix/<engine>/<rep>."""
    out = defaultdict(list)
    for k, r in by.items():
        if k.startswith(prefix + '/'):
            rest = k[len(prefix) + 1:].split('/')
            if len(rest) == 2:
                out[rest[0]].append(r)
    return out


def med(rs, f):
    xs = [r[f] for r in rs if isinstance(r.get(f), (int, float))]
    return statistics.median(xs) if xs else None


def fmt(x, d=1):
    if x is None:
        return '–'
    if isinstance(x, float) and abs(x) >= 100:
        return f'{x:,.0f}'
    return f'{x:,.{d}f}' if isinstance(x, float) else f'{x:,}'


def ratio(a, b):
    return f'{b / a:.2f}x' if a and b else '–'


ENGS = [('go', 'Go v3'), ('rsA', 'Rust A'), (B, 'Rust B')]
HC = ENGS


def table(title, rows, sizes=('1m', '10m'), threads=('4', '1')):
    print(f'\n### {title}\n')
    cols = [(s, t) for s in sizes for t in threads]
    hdr = '| metric | ' + ' | '.join(f'{s} t{t} {n}' for s, t in cols for _, n in ENGS) + ' |'
    print(hdr)
    print('|' + '---|' * (1 + len(cols) * len(ENGS)))
    for label, fn in rows:
        cells = []
        for s, t in cols:
            for e, _ in ENGS:
                try:
                    cells.append(fmt(fn(s, t, e)))
                except Exception:
                    cells.append('–')
        print(f'| {label} | ' + ' | '.join(cells) + ' |')


def g(prefix, field, s, t, e, mode=None):
    p = prefix.format(s=s, t=t, mode=mode)
    return med(group(p).get(e, []), field)


def mib(x):
    return x / 2**20 if x else None


rows_ingest = [
    ('events/s (acked, fsync)', lambda s, t, e: g('ingest/{s}/t{t}', 'ev_per_s', s, t, e)),
    ('ack time s', lambda s, t, e: g('ingest/{s}/t{t}', 'ack_s', s, t, e)),
    ('peak RSS MiB (ingest process)', lambda s, t, e: g('ingest/{s}/t{t}', 'time_peak_mib', s, t, e)),
    ('log MiB', lambda s, t, e: mib(g('ingest/{s}/t{t}', 'log_bytes', s, t, e))),
    ('parts MiB', lambda s, t, e: mib(g('ingest/{s}/t{t}', 'parts_bytes', s, t, e))),
]
rows_rebuild = [
    ('rebuild s', lambda s, t, e: g('rebuild/{s}/t{t}', 'rebuild_s', s, t, e)),
    ('rebuild peak RSS MiB', lambda s, t, e: g('rebuild/{s}/t{t}', 'time_peak_mib', s, t, e)),
]
rows_q = [
    ('30-day dashboard sum of p50, ms', lambda s, t, e: g('queries/{s}/t{t}/dash', 'sum30', s, t, e)),
    ('all 49 specs, sum of p50, ms', lambda s, t, e: sum_p50(s, t, e)),
    ('cold first pass of 49 specs, ms', lambda s, t, e: g('queries/{s}/t{t}/dash', 'cold_all_ms', s, t, e)),
    ('warm RSS after dashboard, MiB', lambda s, t, e: g('queries/{s}/t{t}/dash', 'rss_warm_mib', s, t, e)),
    ('warm RSS after +300 random, MiB', lambda s, t, e: g('queries/{s}/t{t}/full', 'rss_warm_mib', s, t, e)),
    ('  of which anonymous, MiB', lambda s, t, e: g('queries/{s}/t{t}/full', 'rss_anon_mib', s, t, e)),
    ('  of which file-backed, MiB', lambda s, t, e: g('queries/{s}/t{t}/full', 'rss_file_mib', s, t, e)),
    ('peak RSS of the query process, MiB', lambda s, t, e: g('queries/{s}/t{t}/full', 'time_peak_mib', s, t, e)),
]


def sum_p50(s, t, e):
    rs = group(f'queries/{s}/t{t}/dash').get(e, [])
    if not rs:
        return None
    return statistics.median(sum(v[0] for v in r['timings'].values()) for r in rs)


rows_open = [
    ('open ms (cold cache)', lambda s, t, e: med(group(f'open/{s}/cold').get(e, []), 'open_ms')),
    ('first query ms (cold)', lambda s, t, e: med(group(f'open/{s}/cold').get(e, []), 'first_query_ms')),
    ('open ms (warm cache)', lambda s, t, e: med(group(f'open/{s}/warm').get(e, []), 'open_ms')),
    ('RSS after open + first query, MiB', lambda s, t, e: med(group(f'open/{s}/warm').get(e, []), 'rss_first_query_mib')),
]


def allocs(s, e, f):
    # Allocation counts do not depend on the allocator: B final (jemalloc) is counted with the
    # same code built with the counting allocator (rsBnommappgo's record).
    r = by.get(f'allocs/{s}/{e}') or (by.get(f'allocs/{s}/rsBnommappgo') if e == 'rsBfinal' else None)
    return r.get(f) if r else None


rows_alloc = [
    ('allocations, dashboard cold pass', lambda s, t, e: allocs(s, e, 'cold_allocs')),
    ('allocated MiB, cold pass', lambda s, t, e: allocs(s, e, 'cold_alloc_mib')),
    ('allocations, warm pass', lambda s, t, e: allocs(s, e, 'warm_allocs')),
    ('allocated MiB, warm pass', lambda s, t, e: allocs(s, e, 'warm_alloc_mib')),
    ('live heap, MiB (Go: live after last GC; Rust: allocated - freed)', lambda s, t, e: allocs(s, e, 'live_after_last_gc_mib' if e == 'go' else 'heap_after_warm_mib')),
]

print(f'Medians over repetitions; Rust B = {B}. t4 = 4 cores, t1 = pinned to one core (GOMAXPROCS=1 / HSTORE_THREADS=1).')
table('Ingest (generator in a separate process: a pre-generated stream file on stdin)', rows_ingest)
table('Rebuild', rows_rebuild)
table('Queries', rows_q)
table('Open', rows_open, threads=('4',))
table('Heap and allocations (dashboard, 4 cores)', rows_alloc, threads=('4',))

# Result equality.
print('\n### Result equality (349 results: 49 specs + 300 random queries, JSON-equal to the first engine)\n')
for k, r in by.items():
    if k.startswith('queries-equal/'):
        print(f'- `{k}`: ' + ', '.join(f'{x}: {v["n"]} compared, {len(v["diffs"])} differ' for x, v in r.items() if isinstance(v, dict)))
for k, r in by.items():
    if k.startswith('check/') or k == 'hc/check':
        print(f'- `{k}`: ' + json.dumps({x: v for x, v in r.items() if x != 'key'}))

# Per-query latencies.
for s in ('1m', '10m'):
    for t in ('4', '1'):
        per = {}
        for e, _ in ENGS:
            rs = group(f'queries/{s}/t{t}/dash').get(e, [])
            if rs:
                per[e] = {q: (statistics.median(r['timings'][q][0] for r in rs), statistics.median(r['timings'][q][1] for r in rs)) for q in rs[0]['timings']}
        if not per:
            continue
        print(f'\n### Per-query p50 / p95 ms, {s}, {t} thread(s)\n')
        print('| query | ' + ' | '.join(f'{n} p50 | {n} p95' for e, n in ENGS if e in per) + ' | A/Go | B/Go |')
        print('|---|' + '---|---|' * len(per) + '---|---|')
        names = list(next(iter(per.values())).keys())
        for q in names:
            cells = []
            for e, _ in ENGS:
                if e in per:
                    cells += [fmt(per[e][q][0], 2), fmt(per[e][q][1], 2)]
            go = per.get('go', {}).get(q, (None,))[0]
            a = per.get('rsA', {}).get(q, (None,))[0]
            b = per.get(B, {}).get(q, (None,))[0]
            print(f'| {q} | ' + ' | '.join(cells) + f' | {ratio(go, a)} | {ratio(go, b)} |')

# Stage B optimizations one at a time on top of A.
VAR = [('rsA', 'A (baseline)'), ('rsAbucket', '+ bucket cache'), ('rsAkernel', '+ const-generic kernel'), ('rsAsimd', '+ AVX2 unpack'),
       ('rsAwidths', '+ per-width unpack'), ('rsAmmap', '+ mmap'), ('rsAlto', '+ LTO'), ('rsBnommap', 'B without mmap, no PGO'),
       ('rsBnommappgo', 'B without mmap + PGO'), ('rsB', 'B with mmap, no PGO'), ('rsBpgo', 'B with mmap + PGO')]
print('\n### Stage B optimizations, each alone on top of A (4 cores)\n')
print('| variant | 1M 30d sum ms | 1M all 49 ms | 1M warm RSS dash | 10M 30d sum ms | 10M all 49 ms | 10M warm RSS dash | 10M RSS +300 |')
print('|---|---|---|---|---|---|---|---|')
for e, n in VAR:
    c = []
    for s in ('1m', '10m'):
        c += [fmt(g('queries/{s}/t{t}/dash', 'sum30', s, '4', e)), fmt(sum_p50(s, '4', e)), fmt(g('queries/{s}/t{t}/dash', 'rss_warm_mib', s, '4', e))]
    c.append(fmt(g('queries/{s}/t{t}/full', 'rss_warm_mib', '10m', '4', e)))
    print(f'| {n} | ' + ' | '.join(c) + ' |')

ALLOC = [('rsA', 'mimalloc (A default)'), ('rsAmipurge', 'mimalloc, purge_delay=0, no eager commit'), ('rsAje', 'jemalloc'), ('rsAmusl', 'musl malloc'), ('rsAglibc', 'glibc malloc (dynamic, reference)')]
print('\n### Allocators (Rust A, 4 cores)\n')
print('| allocator | 1M ingest ev/s | 1M ingest peak MiB | 10M ingest ev/s | 10M ingest peak MiB | 1M 30d ms | 1M RSS dash | 10M 30d ms | 10M RSS dash | 10M RSS +300 |')
print('|---|---|---|---|---|---|---|---|---|---|')
for e, n in ALLOC:
    c = []
    for s in ('1m', '10m'):
        c += [fmt(g('ingest/{s}/t{t}', 'ev_per_s', s, '4', e)), fmt(g('ingest/{s}/t{t}', 'time_peak_mib', s, '4', e))]
    for s in ('1m', '10m'):
        c += [fmt(g('queries/{s}/t{t}/dash', 'sum30', s, '4', e)), fmt(g('queries/{s}/t{t}/dash', 'rss_warm_mib', s, '4', e))]
    c.append(fmt(g('queries/{s}/t{t}/full', 'rss_warm_mib', '10m', '4', e)))
    print(f'| {n} | ' + ' | '.join(c) + ' |')

print('\n### zstd decoding of every part section (1 core)\n')
print('| decoder | size | parts | file MiB | raw MiB | ms | raw MiB/s |')
print('|---|---|---|---|---|---|---|')
for s in ('1m', '10m'):
    for e, n in (('rsAc', 'libzstd (C, zstd crate)'), ('rsAruz', 'ruzstd (pure Rust)')):
        rs = group(f'decode/{s}').get(e, [])
        if rs:
            m = med(rs, 'ms_p50')
            print(f'| {n} | {s} | {rs[0]["parts"]} | {fmt(rs[0]["file_mib"])} | {fmt(rs[0]["raw_mib"])} | {fmt(m)} | {fmt(rs[0]["raw_mib"] / m * 1000)} |')

print('\n### High cardinality (10M rows, 1M distinct paths, 4 cores)\n')
print('| step | ' + ' | '.join(n for e, n in HC) + ' |')
print('|---|' + '---|' * len(HC))
for step, f in (('ingest', 'total_s'), ('ingest', 'time_peak_mib'), ('rebuild', 'wall_s'), ('rebuild', 'peak_mib')):
    print(f'| {step} {f} | ' + ' | '.join(fmt(by.get(f'hc/{step}/{e}', {}).get(f)) for e, _ in HC) + ' |')
for q in ('top10_pv_30d', 'top10_visitors_30d', 'top10_pv_all', 'top10_visitors_all', 'nolimit_all'):
    cells = []
    for e, _ in HC:
        r = by.get(f'hc/q/{q}/{e}', {})
        cells.append(f'{fmt(r.get("wall_s"), 2)} s, {fmt(r.get("peak_mib"))} MiB, {r.get("lines", "–")} lines, md5 {r.get("md5", "–")}')
    print(f'| {q} | ' + ' | '.join(cells) + ' |')
