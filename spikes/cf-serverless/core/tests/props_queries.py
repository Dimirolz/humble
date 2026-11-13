#!/usr/bin/env python3
"""Raw-props query specs for the differential (outbound/download URLs are listed by
grouping custom events by their raw props string; the core answers it on the scan path only).

  python3 props_queries.py Q320.json N SEED > Qp.json

group_by "props" with an event_name filter (or none, or another dimension's filter), filters on props
(eq on a whole props string, contains, prefix, neq, in), group by path/time with a props filter; zones
with odd midnights, partial days and slot edges, as in filter_queries.py."""
import json, random, sys

qf, n, seed = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
r = random.Random(seed)
base = json.load(open(qf))
dash = [q for q in base if q["id"] < "q024" and not q.get("filters") and not q.get("group_by")]
ZONES = ["UTC", "Asia/Tbilisi", "Asia/Kathmandu", "Pacific/Chatham", "America/St_Johns", "Europe/Berlin"]
DAY, HOUR, SLOT = 86_400_000_000, 3_600_000_000, 900_000_000
NAMES = ["signup", "purchase", "video_play", "click", "download", "nope"]
PLANS = ["free", "pro", "team", "enterprise"]


def props_filter():
    x = r.random()
    p = r.choice(PLANS)
    if x < 0.3:
        return {"dim": "props", "op": "eq", "values": [json.dumps({"plan": p}, separators=(",", ":"))]}
    if x < 0.55:
        return {"dim": "props", "op": "contains", "values": [f'"plan":"{p}"']}
    if x < 0.7:
        return {"dim": "props", "op": "prefix", "values": [r.choice(['{"plan"', '{"video"', "{"])]}
    if x < 0.85:
        return {"dim": "props", "op": "neq", "values": [""]}
    return {"dim": "props", "op": "in", "values": sorted({json.dumps({"plan": p}, separators=(",", ":")), ""})}


out = []
while len(out) < n:
    b = r.choice(dash)
    q = {"site": b["site"], "tz": r.choice(ZONES + [b["tz"]] * 2)}
    lo, hi = b["from"], b["to"]
    x = r.random()
    if x < 0.4:
        q["from"], q["to"] = lo + r.randrange(-14, 15) * HOUR, hi + r.randrange(-14, 15) * HOUR
    elif x < 0.7:
        d0 = lo + r.randrange(30) * DAY
        q["from"], q["to"] = d0, d0 + r.choice([1, 2, 7, 14]) * DAY
    elif x < 0.9:
        q["from"] = lo + r.randrange(30 * DAY)
        q["to"] = q["from"] + r.randrange(HOUR, 10 * DAY)
    else:
        s = lo + r.randrange(30 * 96) * SLOT
        q["from"], q["to"] = s + r.choice([-1, 0, 1]), s + r.randrange(1, 400) * SLOT + r.choice([-1, 0, 1])
    fs = []
    y = r.random()
    if y < 0.6:  # the link list's shape: group by props, one event name
        q["group_by"] = "props"
        if r.random() < 0.85:
            fs.append({"dim": "event_name", "op": "eq", "values": [r.choice(NAMES)]})
        if r.random() < 0.25:
            fs.append(r.choice([{"dim": "country", "op": "eq", "values": ["US"]}, {"dim": "device", "op": "neq", "values": ["mobile"]}, props_filter()]))
        q["order_by"] = r.choice(["events", "events", "visitors", ""])
    else:  # props as a filter
        q["group_by"] = r.choice(["", "path", "time:day", "event_name", "props", "country"])
        fs.append(props_filter())
        if r.random() < 0.3:
            fs.append({"dim": "event_name", "op": "eq", "values": [r.choice(NAMES)]})
    if not q["group_by"]:
        del q["group_by"]
    q["filters"] = fs
    q["limit"] = r.choice([0, 0, 10, 50])
    q["id"] = f"p{len(out):03d}"
    out.append(q)
json.dump(out, sys.stdout)
