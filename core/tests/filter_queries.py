#!/usr/bin/env python3
"""Filter-heavy query specs for the differential (filter-set blocks, src/core/fx.ts).

  python3 filter_queries.py Q320.json EXP320.json N SEED > Qf.json

Takes the dashboard queries of the random 320 set (site/range/zone, and the values its group-by rows
show) and builds what a filtered dashboard asks: 1-4 filters (eq/neq/in/contains/prefix, empty values,
entry/exit page, several filters on one dimension, filters on the grouped dimension), groups over the
dashboard lists and time:hour/day/week, local zones with odd midnights (Asia/Tbilisi, Asia/Kathmandu,
Australia/Lord_Howe, Pacific/Chatham, America/St_Johns), partial first/last days, ranges cut inside a
15-minute slot, metric subsets, orders and limits."""
import json, random, sys

qf, ef, n, seed = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
r = random.Random(seed)
base = json.load(open(qf))
exp = {x["id"]: x for x in json.load(open(ef))}
vals = {}
for q in base:
    g = q.get("group_by")
    if g and not g.startswith("time:"):
        for row in exp[q["id"]]["rows"]:
            vals.setdefault((q["site"], g), set()).add(row["key"])
vals = {k: sorted(v) for k, v in vals.items()}
dash = [q for q in base if q["id"] < "q024" and not q.get("filters") and not q.get("group_by")]
sites = sorted({q["site"] for q in base})
DIMS = ["path", "path", "country", "country", "ref_host", "browser", "os", "device", "utm_source", "event_name", "entry_page", "exit_page", "city", "utm_medium"]
GROUPS = ["", "", "time:day", "time:day", "time:hour", "time:week", "path", "entry_page", "exit_page", "ref_host", "country", "browser", "os", "device", "utm_source", "event_name", "city"]
ZONES = ["UTC", "Asia/Tbilisi", "Asia/Tbilisi", "Asia/Kathmandu", "Australia/Lord_Howe", "Pacific/Chatham", "America/St_Johns", "America/New_York", "Europe/Berlin"]
DAY, HOUR, SLOT = 86_400_000_000, 3_600_000_000, 900_000_000


def value(site, dim):
    v = vals.get((site, dim)) or vals.get((site, "path")) or ["/"]
    return v[min(int(r.paretovariate(1.0)) - 1, len(v) - 1)] if r.random() < 0.8 else r.choice(v)


def filt(site, dim):
    v = value(site, dim)
    x = r.random()
    if x < 0.45:
        return {"dim": dim, "op": "eq", "values": [v]}
    if x < 0.55:
        return {"dim": dim, "op": "neq", "values": [v]}
    if x < 0.75:
        return {"dim": dim, "op": "in", "values": sorted({v, value(site, dim), value(site, dim)})}
    if x < 0.9:
        i = r.randrange(max(1, len(v) - 1)) if v else 0
        return {"dim": dim, "op": "contains", "values": [v[i:i + 1 + r.randrange(3)]]}
    return {"dim": dim, "op": "prefix", "values": [v[: 1 + r.randrange(max(1, len(v)))]]}


out = []
while len(out) < n:
    b = r.choice(dash)
    site = b["site"]
    q = {"site": site, "tz": r.choice(ZONES + [b["tz"]] * 3)}
    lo, hi = b["from"], b["to"]
    x = r.random()
    if x < 0.4:  # whole range, shifted to the zone's days by whole hours
        q["from"], q["to"] = lo + r.randrange(-14, 15) * HOUR, hi + r.randrange(-14, 15) * HOUR
    elif x < 0.7:  # some days
        d0 = lo + r.randrange(30) * DAY
        q["from"], q["to"] = d0, d0 + r.choice([1, 1, 2, 7, 14]) * DAY
    elif x < 0.9:  # partial first and last days, inside a slot
        q["from"] = lo + r.randrange(30 * DAY)
        q["to"] = q["from"] + r.randrange(HOUR, 10 * DAY)
    else:  # slot edges +-1 us
        s = lo + r.randrange(30 * 96) * SLOT
        q["from"], q["to"] = s + r.choice([-1, 0, 1]), s + r.randrange(1, 400) * SLOT + r.choice([-1, 0, 1])
    g = r.choice(GROUPS)
    if g == "time:hour" and q["to"] - q["from"] > 3 * DAY:
        g = "time:day"
    if g:
        q["group_by"] = g
    nf = r.choice([1, 1, 1, 2, 2, 2, 3, 4])
    fs = []
    for i in range(nf):
        d = r.choice(DIMS)
        if i == 0 and g and not g.startswith("time:") and r.random() < 0.3:
            d = g
        if i == 1 and r.random() < 0.15:
            d = fs[0]["dim"]  # two filters on one dimension
        fs.append(filt(site, d))
    q["filters"] = fs
    if r.random() < 0.2:
        q["metrics"] = r.randrange(1, 15)
    o = r.choice(["", "", "visitors", "sessions", "events", "pageviews"])
    if o:
        q["order_by"] = o
    q["limit"] = r.choice([0, 5, 10, 10, 10, 50])
    q["id"] = f"f{len(out):03d}"
    out.append(q)
json.dump(out, sys.stdout)
