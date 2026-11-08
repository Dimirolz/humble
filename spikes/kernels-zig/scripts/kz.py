#!/usr/bin/env python3
"""Kernel tournament harness: one JSON-lines protocol (`rstore serve`'s ops open/query) for every engine.

  kz.py gen   --n N --seed S --out FILE          random K1-K4 queries (Go store.Query JSON)
  kz.py diff  --data DIR --queries FILE --ref goref=CMD --eng kz=CMD ...   compare against the reference
  kz.py bench --data DIR --out FILE --reps R --runs N --threads 1,4 --eng name=CMD ...
              interleaved: for each rep, each thread count, each engine (rotating order) a fresh process
              runs the fixed kernel set N times warm; per query wall time measured here (same pipe
              overhead for all engines) and in-engine where reported; peak RSS from /proc/PID/status.

Engines are started with HSTORE_THREADS=t and pinned with taskset to t CPUs (GOMAXPROCS=t for Go).
"""
import argparse, json, os, random, subprocess, sys, time, statistics, datetime

SITES = [("site-a", "America/New_York"), ("site-b", "Europe/Berlin"), ("site-c", "Asia/Kathmandu"), ("site-d", "Australia/Lord_Howe")]
ZONES = ["America/New_York", "Europe/Berlin", "Asia/Kathmandu", "Australia/Lord_Howe", "UTC", "Pacific/Apia"]
COUNTRIES = ["US", "DE", "GB", "FR", "IN", "CA", "BR", "NL", "MA", "ZZ"]  # ZZ never occurs
DAY = 86400_000_000
START = int(datetime.datetime(2025, 3, 1, tzinfo=datetime.timezone.utc).timestamp()) * 1_000_000
DAYS = 42


def local_midnight(tzname, y, m, d):
    from zoneinfo import ZoneInfo
    return int(datetime.datetime(y, m, d, tzinfo=ZoneInfo(tzname)).timestamp()) * 1_000_000


def cpus():
    return sorted(os.sched_getaffinity(0))


class Engine:
    def __init__(self, name, cmd, threads, data):
        self.name = name
        env = dict(os.environ, HSTORE_THREADS=str(threads), GOMAXPROCS=str(threads))
        pin = ",".join(map(str, cpus()[:threads]))
        self.p = subprocess.Popen(["taskset", "-c", pin] + cmd.split(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, text=True, bufsize=1)
        r = self.call({"op": "open", "dir": data})
        if not r.get("ok"):
            raise SystemExit(f"{name}: open failed: {r}")

    def call(self, req):
        self.p.stdin.write(json.dumps(req) + "\n")
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        if not line:
            raise SystemExit(f"{self.name}: died")
        return json.loads(line)

    def query(self, q):
        t0 = time.perf_counter_ns()
        r = self.call({"op": "query", "q": q, "use_rollups": False})
        wall = (time.perf_counter_ns() - t0) / 1000
        return r, wall

    def peak_rss_mib(self):
        # taskset execs the engine, so the pid is the engine's
        with open(f"/proc/{self.p.pid}/status") as f:
            for l in f:
                if l.startswith("VmHWM:"):
                    return int(l.split()[1]) / 1024
        return -1

    def close(self):
        rss = self.peak_rss_mib()
        self.p.stdin.close()
        self.p.wait()
        return rss


def kernel_of(q):
    if q.get("filters"):
        return "k3"
    g = q.get("group_by", "")
    return {"path": "k1", "": "k2", "time:hour": "k4"}[g]


def normalize(q, r):
    if not r.get("ok"):
        return ("error", r.get("error"))
    rows = r["rows"]
    k = kernel_of(q)
    if k in ("k1", "k4"):
        return [(x["Key"], x["Pageviews"]) for x in rows]
    if k == "k2":
        return [x["Visitors"] for x in rows]
    return [(x["Pageviews"], x["Visitors"]) for x in rows]


def mk(kind, site, frm, to, tz, rnd, paths):
    q = {"site": site, "from": frm, "to": to, "tz": tz}
    if kind == "k1":
        q.update(group_by="path", metrics=1, limit=rnd.choice([10, 10, 10, 3, 25]))
    elif kind == "k2":
        q.update(metrics=2)
    elif kind == "k3":
        path = rnd.choice(paths[:40]) if rnd.random() < 0.95 else "/no-such-page"
        q.update(metrics=3, filters=[{"dim": "country", "op": "eq", "values": [rnd.choice(COUNTRIES)]}, {"dim": "path", "op": "eq", "values": [path]}])
        if rnd.random() < 0.5:
            q["filters"].reverse()
    else:
        q.update(group_by="time:hour", metrics=1)
    return q


def gen(args):
    rnd = random.Random(args.seed)
    paths = json.load(open(args.paths))
    tss = json.load(open(args.ts)) if args.ts else {}
    out = []
    for i in range(args.n):
        for kind in ("k1", "k2", "k3", "k4"):
            site, tz = rnd.choice(SITES)
            if kind == "k4" and rnd.random() < 0.25:
                tz = rnd.choice(ZONES)  # more zones than the sites': Apia, UTC, half-hour DST
            r = rnd.random()
            if tss and rnd.random() < 0.2:  # a bound exactly on an event (or 1 us after it)
                t = rnd.choice(tss[site]) + rnd.choice([0, 1])
                n = rnd.randrange(1, 10 * DAY)
                frm, to = (t, t + n) if rnd.random() < 0.5 else (t - n, t)
            elif r < 0.5:  # local-midnight range in the zone, 1-35 days (30 for k4 half the time)
                d0 = datetime.date(2025, 3, 1) + datetime.timedelta(days=rnd.randrange(-1, DAYS))
                n = 30 if (kind == "k4" and rnd.random() < 0.5) else rnd.randint(1, 35)
                d1 = d0 + datetime.timedelta(days=n)
                frm, to = local_midnight(tz, d0.year, d0.month, d0.day), local_midnight(tz, d1.year, d1.month, d1.day)
            elif r < 0.95:  # arbitrary instants
                frm = START + rnd.randrange(-DAY, DAYS * DAY)
                to = frm + rnd.randrange(1, 20 * DAY)
            else:  # edge cases: empty, inverted, outside the data
                frm = START + rnd.choice([0, -40 * DAY, 60 * DAY])
                to = frm + rnd.choice([0, 1, DAY])
            out.append(mk(kind, site, frm, to, tz, rnd, paths))
    with open(args.out, "w") as f:
        for q in out:
            f.write(json.dumps(q) + "\n")
    print(f"{len(out)} queries -> {args.out}")


def parse_engs(specs):
    return [tuple(s.split("=", 1)) for s in specs]


def diff(args):
    qs = [json.loads(l) for l in open(args.queries)]
    ref_name, ref_cmd = args.ref.split("=", 1)
    ref = Engine(ref_name, ref_cmd, args.threads, args.data)
    engs = [Engine(n, c, args.threads, args.data) for n, c in parse_engs(args.eng)]
    ndiff = 0
    per = {}
    for i, q in enumerate(qs):
        want = normalize(q, ref.query(q)[0])
        k = kernel_of(q)
        per.setdefault(k, [0, 0])
        per[k][0] += 1
        for e in engs:
            got = normalize(q, e.query(q)[0])
            if got != want:
                ndiff += 1
                per[k][1] += 1
                if ndiff <= 10:
                    print(f"DIFF #{i} {k} {e.name}: q={json.dumps(q)}\n  want={str(want)[:400]}\n  got ={str(got)[:400]}")
    for e in [ref] + engs:
        e.close()
    print(f"{len(qs)} queries x {len(engs)} engines vs {ref_name}: {ndiff} differences; per kernel (queries, diffs): {per}")
    return 1 if ndiff else 0


def bench_queries():
    """The fixed set: the site-a dashboard ranges of Go's benchq (7 and 30 days ending 2025-04-12 local)."""
    tz = "America/New_York"
    end = local_midnight(tz, 2025, 4, 12)
    out = []
    for days in (7, 30):
        d0 = datetime.date(2025, 4, 12) - datetime.timedelta(days=days)
        frm = local_midnight(tz, d0.year, d0.month, d0.day)
        base = {"site": "site-a", "from": frm, "to": end, "tz": tz}
        out.append((f"k1/{days}d", dict(base, group_by="path", metrics=1, limit=10)))
        out.append((f"k2/{days}d", dict(base, metrics=2)))
        out.append((f"k3/{days}d", dict(base, metrics=3, filters=[{"dim": "country", "op": "eq", "values": ["DE"]}, {"dim": "path", "op": "eq", "values": ["/section-3"]}])))
        if days == 30:
            out.append(("k4/30d", dict(base, group_by="time:hour", metrics=1)))
    return out


def pct(xs, p):
    xs = sorted(xs)
    k = (len(xs) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def bench(args):
    qs = bench_queries()
    engs = parse_engs(args.eng)
    res = json.load(open(args.out)) if os.path.exists(args.out) and args.append else []
    for rep in range(args.reps):
        for th in [int(t) for t in args.threads.split(",")]:
            order = engs[rep % len(engs):] + engs[:rep % len(engs)]
            for name, cmd in order:
                e = Engine(name, cmd, th, args.data)
                ref = {}
                for label, q in qs:  # cold-ish first pass (page cache warm), also the answer
                    r, wall = e.query(q)
                    ref[label] = normalize(q, r)
                rec = {"engine": name, "threads": th, "rep": rep, "queries": {}}
                for label, q in qs:
                    walls, ins = [], []
                    for _ in range(args.runs):
                        r, wall = e.query(q)
                        walls.append(wall)
                        if "us" in r:
                            ins.append(r["us"])
                    rec["queries"][label] = {"wall_us": walls, "in_us": ins, "answer": str(ref[label])[:200]}
                rec["peak_rss_mib"] = e.close()
                res.append(rec)
                summ = " ".join(f"{l}={statistics.median(v['wall_us'])/1000:.2f}" for l, v in rec["queries"].items())
                print(f"rep {rep} t{th} {name}: {summ} ms, peak {rec['peak_rss_mib']:.1f} MiB", flush=True)
                json.dump(res, open(args.out, "w"))


def report(args):
    res = json.load(open(args.inp))
    engs, ths, labels = [], [], []
    for r in res:
        if r["engine"] not in engs:
            engs.append(r["engine"])
        if r["threads"] not in ths:
            ths.append(r["threads"])
        for l in r["queries"]:
            if l not in labels:
                labels.append(l)
    # answers must agree across engines
    for l in labels:
        ans = {r["queries"][l]["answer"] for r in res if l in r["queries"]}
        if len(ans) != 1:
            print(f"WARNING: answers differ for {l}")
    for th in ths:
        print(f"\n### {th} thread(s): p50 / p95 ms (wall, through the pipe; all runs of all reps pooled)\n")
        print("| kernel | " + " | ".join(engs) + " |")
        print("|---" * (len(engs) + 1) + "|")
        for l in labels:
            cells = []
            for e in engs:
                xs = [x for r in res if r["engine"] == e and r["threads"] == th for x in r["queries"][l]["wall_us"]]
                cells.append(f"{pct(xs, .5)/1000:.2f} / {pct(xs, .95)/1000:.2f}" if xs else "-")
            print(f"| {l} | " + " | ".join(cells) + " |")
        cells = []
        for e in engs:
            rs = [r["peak_rss_mib"] for r in res if r["engine"] == e and r["threads"] == th]
            cells.append(f"{statistics.median(rs):.1f}" if rs else "-")
        print("| peak RSS MiB (median of reps) | " + " | ".join(cells) + " |")
        cells = []
        for e in engs:
            xs = [x for r in res if r["engine"] == e and r["threads"] == th for x in r["queries"][labels[0]]["in_us"]]
            ws = [x for r in res if r["engine"] == e and r["threads"] == th for x in r["queries"][labels[0]]["wall_us"]]
            cells.append(f"{(statistics.median(ws)-statistics.median(xs))/1000:.3f}" if xs else "n/a")
        print(f"| pipe+JSON overhead on {labels[0]}, ms (wall - in-engine) | " + " | ".join(cells) + " |")


def main():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd", required=True)
    g = sp.add_parser("gen")
    g.add_argument("--n", type=int, default=300)
    g.add_argument("--seed", type=int, default=1)
    g.add_argument("--paths", required=True)
    g.add_argument("--ts", help="event timestamps per site (goref sample_ts)")
    g.add_argument("--out", required=True)
    d = sp.add_parser("diff")
    d.add_argument("--data", required=True)
    d.add_argument("--queries", required=True)
    d.add_argument("--ref", required=True)
    d.add_argument("--eng", action="append", required=True)
    d.add_argument("--threads", type=int, default=4)
    b = sp.add_parser("bench")
    b.add_argument("--data", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--reps", type=int, default=3)
    b.add_argument("--runs", type=int, default=30)
    b.add_argument("--threads", default="1,4")
    b.add_argument("--append", action="store_true")
    b.add_argument("--eng", action="append", required=True)
    r = sp.add_parser("report")
    r.add_argument("inp")
    a = ap.parse_args()
    sys.exit({"gen": gen, "diff": diff, "bench": bench, "report": report}[a.cmd](a) or 0)


if __name__ == "__main__":
    main()
