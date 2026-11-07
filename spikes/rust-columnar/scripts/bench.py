#!/usr/bin/env python3
"""Go v3 vs Rust benchmarks, interleaved, raw records appended to $OUT/results.jsonl (resumable: a
record already there is not measured again). Medians and tables: scripts/report.py.

  bench.py [--sizes 1m,10m] [--reps 3] [--threads 4,1] [--engines go=BIN,rsA=BIN,...] PHASE...

Phases: streams ingest check open queries rebuild allocs hc
Engines: `go` is hstore (go-columnar-v3/cmd/hstore); every other name is an rstore binary.
Threads: 4 = the machine (4 cores); 1 = pinned to one core (taskset, first allowed CPU) with GOMAXPROCS=1 and
HSTORE_THREADS=1.
"""
import argparse, json, os, shutil, subprocess, sys, time

RUNS = '/tmp/runs'
OUT = os.environ.get('OUT', RUNS + '/rbench')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BIN = RUNS + '/bench'
HSTORE = BIN + '/hstore'
HHARNESS = BIN + '/hharness'
SIZES = {'1m': 1_000_000, '10m': 10_000_000}
QRUNS = {'1m': 30, '10m': 15}

ap = argparse.ArgumentParser()
ap.add_argument('--sizes', default='1m,10m')
ap.add_argument('--reps', type=int, default=3)
ap.add_argument('--threads', default='4,1')
ap.add_argument('--engines', default=f'go={HSTORE},rsA={ROOT}/target/x86_64-unknown-linux-musl/dist/rstore')
ap.add_argument('--countalloc', default=f'{ROOT}/target/countalloc/release/rstore')
ap.add_argument('--modes', default='dash,full', help='queries phase: dash (dashboard only) and/or full (+300 random)')
ap.add_argument('--share', default='', help='engine whose datasets the other Rust engines read (variants of one format)')
ap.add_argument('phases', nargs='+')
a = ap.parse_args()
ENG = dict(e.split('=', 1) for e in a.engines.split(','))
os.makedirs(OUT, exist_ok=True)
RES = OUT + '/results.jsonl'
done = set()
if os.path.exists(RES):
    for l in open(RES):
        r = json.loads(l)
        done.add(r['key'])


def log(*x):
    print(time.strftime('%H:%M:%S'), *x, flush=True)


def record(key, **kv):
    kv['key'] = key
    with open(RES, 'a') as f:
        f.write(json.dumps(kv) + '\n')
    done.add(key)
    log(key, {k: (round(v, 2) if isinstance(v, float) else v) for k, v in kv.items() if k not in ('key', 'timings', 'results')})


def env_for(threads):
    e = dict(os.environ)
    e.pop('HSTORE_HIGHCARD_PATHS', None)
    if threads == '1':
        e['GOMAXPROCS'] = '1'
        e['HSTORE_THREADS'] = '1'
    return e


def pin(threads):
    # The first CPU this process may use (containers expose 4 CPUs with arbitrary numbers, e.g. 1,2,11,13).
    return ['taskset', '-c', str(min(os.sched_getaffinity(0)))] if threads == '1' else []


def timed(cmd, threads, stdin=None, env=None):
    """Runs cmd under /usr/bin/time -v; returns (max RSS MiB, wall seconds, stdout)."""
    t = OUT + '/time.txt'
    p = subprocess.run(['/usr/bin/time', '-v', '-o', t] + pin(threads) + cmd, stdin=stdin, env=env or env_for(threads),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if p.returncode != 0:
        raise SystemExit(f'failed: {cmd}\n{p.stderr[-3000:]}')
    txt = open(t).read()
    kb = [int(l.split()[-1]) for l in txt.splitlines() if 'Maximum resident' in l][0]
    el = [l.split()[-1] for l in txt.splitlines() if 'Elapsed' in l][0]
    sec = sum(float(x) * 60 ** i for i, x in enumerate(reversed(el.split(':'))))
    return kb / 1024, sec, p.stdout


def du(p):
    return int(subprocess.check_output(['du', '-sb', p]).split()[0]) if os.path.exists(p) else 0


def evict(d):
    subprocess.run(['sh', '-c', f'find {d} -type f -print0 | xargs -0 -I{{}} dd of={{}} oflag=nocache conv=notrunc,fdatasync count=0 status=none'], check=False)


def order(rep):
    names = list(ENG)
    return names if rep % 2 == 0 else names[::-1]


def stream(size, hc=False):
    p = f'{OUT}/stream-{size}{"-hc" if hc else ""}.bin'
    if not os.path.exists(p):
        e = env_for('4')
        if hc:
            e['HSTORE_HIGHCARD_PATHS'] = '1000000'
        log('generating', p)
        with open(p + '.tmp', 'wb') as f:
            subprocess.run([HSTORE, 'gen-stream', '-rows', str(SIZES[size])], stdout=f, env=e, check=True)
        os.rename(p + '.tmp', p)
    return p


def data(eng, size):
    if a.share and eng not in ('go', a.share):
        eng = a.share
    return f'{OUT}/data/{eng}-{size}'


def ingest(eng, size, threads, d, hc=False):
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d)
    j = OUT + '/ingest.json'
    with open(stream(size, hc), 'rb') as f:
        peak, sec, _ = timed([ENG[eng], 'ingest', '-stdin', '-out', j, d], threads, stdin=f)
    r = json.load(open(j))
    r.update(time_peak_mib=peak, wall_s=sec, ev_per_s=r['events'] / r['total_s'], log_bytes=du(d + '/log'), parts_bytes=du(d + '/parts'))
    return r


if not os.path.exists(OUT + '/specs.json'):
    subprocess.run([HHARNESS, 'specs', '-out', OUT + '/specs.json'], check=True)
sizes = a.sizes.split(',')
threads_modes = a.threads.split(',')
for phase in a.phases:
    for size in sizes:
        if phase == 'streams':
            stream(size)
        elif phase == 'ingest':
            for th in threads_modes:
                for rep in range(a.reps):
                    for eng in order(rep):
                        key = f'ingest/{size}/t{th}/{eng}/{rep}'
                        if key in done:
                            continue
                        # The last 4-core run's directory is the dataset for the other phases.
                        shared = a.share and eng not in ('go', a.share)
                        d = data(eng, size) if th == '4' and not shared else f'{OUT}/data/scratch'
                        record(key, **ingest(eng, size, th, d))
        elif phase == 'check':
            key = f'check/{size}'
            if key in done:
                continue
            names = list(ENG)
            out = {}
            for x in names[1:]:
                p = subprocess.run([HHARNESS, 'cmpdirs', data(names[0], size), data(x, size)], capture_output=True, text=True)
                out[f'cmpdirs_{names[0]}_{x}'] = json.loads(p.stdout or '{}')
            for x in names:
                p = subprocess.run([ENG[x], 'verify', data(x, size)], capture_output=True, text=True)
                out[f'verify_{x}'] = (p.stdout + p.stderr).strip()
            record(key, **out)
        elif phase == 'open':
            for rep in range(a.reps):
                for eng in order(rep):
                    for mode in ('cold', 'warm'):
                        key = f'open/{size}/{mode}/{eng}/{rep}'
                        if key in done:
                            continue
                        if mode == 'cold':
                            evict(data(eng, size))
                        j = OUT + '/open.json'
                        cmd = [ENG[eng], 'bench-open', '-out', j]
                        if eng != 'go':
                            cmd += ['-specs', OUT + '/specs.json']
                        peak, sec, _ = timed(cmd + [data(eng, size)], '4')
                        r = json.load(open(j))
                        r.update(peak_mib=peak, wall_s=sec)
                        record(key, **r)
        elif phase == 'queries':
            for th in threads_modes:
                for rep in range(a.reps):
                    for eng in order(rep):
                        for mode in a.modes.split(','):
                            key = f'queries/{size}/t{th}/{mode}/{eng}/{rep}'
                            if key in done:
                                continue
                            j = OUT + '/q.json'
                            cmd = [ENG[eng], 'bench-queries', '-runs', str(QRUNS[size]), '-out', j]
                            if mode == 'dash':
                                cmd.append('-norandom')
                            if eng != 'go':
                                cmd += ['-specs', OUT + '/specs.json']
                            peak, sec, _ = timed(cmd + [data(eng, size)], th)
                            r = json.load(open(j))
                            res = r.pop('results')
                            if mode == 'full' and rep == 0:
                                json.dump(res, open(f'{OUT}/results-{size}-t{th}-{eng}.json', 'w'), sort_keys=True)
                            r.update(time_peak_mib=peak, wall_s=sec, sum30=sum(v[0] for k, v in r['timings'].items() if k.endswith('/30d')))
                            record(key, **r)
            key = f'queries-equal/{size}/' + '+'.join(ENG)
            if key not in done and 'full' in a.modes:
                norm = lambda v: json.dumps(json.loads(json.dumps(v).replace('null', '[]')), sort_keys=True)
                names = list(ENG)
                out = {}
                for th in threads_modes:
                    base = json.load(open(f'{OUT}/results-{size}-t{th}-{names[0]}.json'))
                    for x in names[1:]:
                        other = json.load(open(f'{OUT}/results-{size}-t{th}-{x}.json'))
                        diff = [k for k in base if norm(base[k]) != norm(other.get(k))] + [k for k in other if k not in base]
                        out[f't{th}_{x}'] = {'n': len(base), 'diffs': diff}
                record(key, **out)
        elif phase == 'rebuild':
            for th in threads_modes:
                for rep in range(a.reps):
                    for eng in order(rep):
                        key = f'rebuild/{size}/t{th}/{eng}/{rep}'
                        if key in done:
                            continue
                        j = OUT + '/rb.json'
                        peak, sec, _ = timed([ENG[eng], 'bench-rebuild', '-out', j, data(eng, size)], th)
                        r = json.load(open(j))
                        r.update(time_peak_mib=peak, wall_s=sec, parts_bytes=du(data(eng, size) + '/parts'))
                        record(key, **r)
        elif phase == 'decode':
            for rep in range(a.reps):
                for eng in order(rep):
                    key = f'decode/{size}/{eng}/{rep}'
                    if key in done or eng == 'go':
                        continue
                    _, _, out = timed([ENG[eng], 'bench-decode', '-runs', '5', data(eng, size)], '1')
                    record(key, **json.loads(out))
        elif phase == 'allocs':
            for eng in ENG:
                key = f'allocs/{size}/{eng}'
                if key in done:
                    continue
                if eng == 'go':
                    cmd = [HHARNESS, 'bench-allocs', data(eng, size)]
                else:
                    cmd = [a.countalloc, 'bench-allocs', '-specs', OUT + '/specs.json', data(eng, size)]
                _, _, out = timed(cmd, '4')
                record(key, **json.loads(out))
        elif phase == 'hc':
            if size != '10m':
                continue
            q30 = '{"site":"site-a","from":1741824000000000,"to":1744416000000000,"group_by":"path","limit":10%s}'
            qall = '{"site":"site-a","from":1704067200000000,"to":1744416000000000,"group_by":"path"%s}'
            queries = {'top10_pv_30d': q30 % '', 'top10_visitors_30d': q30 % ',"order_by":"visitors"',
                       'top10_pv_all': qall % ',"limit":10', 'top10_visitors_all': qall % ',"limit":10,"order_by":"visitors"', 'nolimit_all': qall % ''}
            for eng in ENG:
                d = f'{OUT}/data/hc-{eng}'
                key = f'hc/ingest/{eng}'
                if key not in done:
                    record(key, **ingest(eng, size, '4', d, hc=True))
                key = f'hc/rebuild/{eng}'
                if key not in done:
                    peak, sec, _ = timed([ENG[eng], 'rebuild', d], '4')
                    record(key, peak_mib=peak, wall_s=sec)
                for name, q in queries.items():
                    key = f'hc/q/{name}/{eng}'
                    if key in done:
                        continue
                    peak, sec, out = timed([ENG[eng], 'query', '-json', q, d], '4')
                    import hashlib
                    record(key, peak_mib=peak, wall_s=sec, lines=out.count('\n'), md5=hashlib.md5(out.encode()).hexdigest()[:8])
            key = 'hc/check'
            if key not in done:
                names = list(ENG)
                p = subprocess.run([HHARNESS, 'cmpdirs', f'{OUT}/data/hc-{names[0]}', f'{OUT}/data/hc-{names[1]}'], capture_output=True, text=True)
                record(key, cmpdirs=json.loads(p.stdout or '{}'))
        else:
            raise SystemExit('unknown phase ' + phase)
log('BENCHDONE', a.phases)
