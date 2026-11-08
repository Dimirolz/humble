#!/usr/bin/env python3
"""Query shapes the random 320 and the boundary set do not produce (found by the mutation check):
metric subsets (`metrics` 1..14, rollup and scan paths) and several filters all on the grouped dimension
(the whole-day table path with more than one filter).
  python3 coverage_queries.py BASE_QUERIES.json > Qc.json      (takes site/range/zone from the base set)"""
import json, sys
base = json.load(open(sys.argv[1]))
src = [q for q in base if q.get("from", 0) < q.get("to", 0)][:4]
out = []
def add(q):
    q = dict(q, id=f"c{len(out):03d}")
    out.append(q)
for b in src:
    r = {k: b[k] for k in ("site", "from", "to", "tz") if k in b}
    for m in range(1, 15):
        for g in (None, "path", "time:day", "entry_page"):
            q = dict(r, metrics=m, limit=20)
            if g: q["group_by"] = g
            add(q)
    for g, fs in [
        ("path", [{"dim": "path", "op": "contains", "values": ["o"]}, {"dim": "path", "op": "neq", "values": ["/"]}]),
        ("path", [{"dim": "path", "op": "prefix", "values": ["/"]}, {"dim": "path", "op": "contains", "values": ["e"]}]),
        ("country", [{"dim": "country", "op": "in", "values": ["DE", "US", "FR"]}, {"dim": "country", "op": "neq", "values": ["US"]}]),
        ("browser", [{"dim": "browser", "op": "contains", "values": ["r"]}, {"dim": "browser", "op": "contains", "values": ["e"]}, {"dim": "browser", "op": "neq", "values": ["Chrome"]}]),
    ]:
        add(dict(r, group_by=g, filters=fs, limit=50))
        add(dict(r, group_by=g, filters=fs, metrics=5, limit=50))
json.dump(out, sys.stdout, indent=0)
