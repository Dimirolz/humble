#!/usr/bin/env python3
"""Time-boundary query specs for the differential (after the kernel duel's `kz.py gen` specs).

  python3 boundary_queries.py EVENTS.jsonl N SEED > Q.json

EVENTS.jsonl is `cforacle events` output. Bounds: 25% exactly on an event timestamp, or 1 us before
or after one; 15-minute slot edges +-1 us (the rollup slot path); local midnights across the March/April
DST switches; zones with 30/45-minute offsets and Pacific/Apia; empty, inverted and out-of-data
ranges; time:hour/day/week groupings and dimension groupings with filters."""
import json, random, sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

evf, n, seed = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
r = random.Random(seed)
ts_by_site, vals = {}, {}
for line in open(evf):
    e = json.loads(line)
    b = json.loads(e["body"])
    ts_by_site.setdefault(b["d"], []).append(e["ts"])
    vals.setdefault("country", set()).add(e["country"])
    vals.setdefault("path", set()).add(b["u"].split("/", 3)[-1].split("?")[0])
for v in ts_by_site.values():
    v.sort()
vals = {k: sorted(x) for k, x in vals.items()}
sites = sorted(ts_by_site)
ZONES = ["UTC", "America/New_York", "Europe/Berlin", "Asia/Kathmandu", "Australia/Lord_Howe", "Pacific/Apia",
         "Australia/Adelaide", "Asia/Kolkata", "America/St_Johns", "Pacific/Chatham"]
DAY, SLOT = 86_400_000_000, 900_000_000
start = datetime(2025, 3, 1)

def midnight(day, tz):
    t = start + timedelta(days=day)
    return int(datetime(t.year, t.month, t.day, tzinfo=ZoneInfo(tz)).timestamp()) * 1_000_000

def bound(site):
    ts = ts_by_site[site]
    k = r.randrange(6)
    if k <= 1:
        return r.choice(ts) + r.choice([-1, 0, 0, 1])          # on an event, or 1 us around it
    if k == 2:
        t = r.choice(ts)
        return t - t % SLOT + r.choice([-1, 0, 1])             # 15-minute slot edge
    if k == 3:
        return r.choice(ts) - r.randrange(3 * 3600_000_000)    # arbitrary microsecond
    return None

qs = []
groups = ["", "", "time:hour", "time:day", "time:week", "path", "country", "entry_page", "exit_page", "browser", "ref_host"]
while len(qs) < n:
    site = r.choice(sites)
    tz = r.choice(ZONES)
    q = {"site": site, "tz": tz}
    x = r.randrange(100)
    if x < 55:
        a, b = bound(site), bound(site)
        if a is None:
            a = r.choice(ts_by_site[site])
        if b is None:
            b = a + r.choice([1, 2, SLOT, 3600_000_000, DAY, 3 * DAY, 9 * DAY])
        q["from"], q["to"] = min(a, b), max(a, b)
    elif x < 75:  # local days around the DST switches (US 03-09, EU 03-30, Lord Howe/Adelaide/Chatham 04-06)
        d = r.choice([7, 8, 9, 28, 29, 30, 35, 36, 37]) + r.choice([-1, 0])
        q["from"], q["to"] = midnight(d, tz), midnight(d + r.choice([1, 1, 2, 7]), tz)
    elif x < 82:
        t = bound(site) or r.choice(ts_by_site[site])
        q["from"] = q["to"] = t                                    # empty
    elif x < 88:
        t = r.choice(ts_by_site[site])
        q["from"], q["to"] = t, t - 1 - r.randrange(DAY)           # inverted
    elif x < 94:
        lo, hi = ts_by_site[site][0], ts_by_site[site][-1]
        q["from"], q["to"] = r.choice([(lo - 9 * DAY, lo), (hi + 1, hi + 5 * DAY), (lo - 1, lo + 1), (hi, hi + 1)])
    else:
        q["from"], q["to"] = midnight(0, tz), midnight(42, tz)
    g = r.choice(groups)
    if g == "time:hour" and q["to"] - q["from"] > 3 * DAY:
        g = "time:day"
    if g:
        q["group_by"] = g
    if r.randrange(3) == 0:
        dim = r.choice(["country", "path"])
        q["filters"] = [{"dim": dim, "op": r.choice(["eq", "neq"]), "values": [r.choice(vals[dim])]}]
        if r.randrange(2) == 0 and dim == "path":
            q["filters"][0] = {"dim": "path", "op": "prefix", "values": ["/blog"]}
    q["limit"] = r.choice([0, 0, 10, 50])
    q["order_by"] = r.choice(["", "visitors", "sessions", "events"])
    q["id"] = "b%04d" % len(qs)
    qs.append(q)
json.dump(qs, sys.stdout)
