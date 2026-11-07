#!/usr/bin/env python3
"""Writes results/steps/table.md: the step table of the JOURNAL, and p50/p95 per query per step."""
import json, os
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STEPS = ["step1-streaming", "step2-packed", "step2-packedzstd", "step3-rollups", "final"]
def load(step, size):
    p = f"{ROOT}/results/steps/{step}-{size}.json"
    return json.load(open(p)) if os.path.exists(p) else None
base = {s: json.load(open(f"/tmp/runs/base/{s}/queries.json")) for s in ("1m", "10m")}
out = ["# Steps: memory, disk, sum of 30-day p50\n",
       "`warm` and `peak` come from `bench-queries` (the dashboard and 300 random queries) in one process; every step ran on the same log. "
       "Each step was run once, on a machine with visible drift: compare sums, and see `results/final/interleaved-10m.json` for the interleaved v2/final comparison.\n",
       "| step | size | warm RSS | peak RSS | Go heap | parts MiB | rebuild peak | rebuild s | cold dashboard ms | sum 30d p50 ms | diffs vs v2 |",
       "|---|---|---|---|---|---|---|---|---|---|---|"]
for s in ("1m", "10m"):
    b = base[s]
    t = b["timings"]
    disk = open(f"/tmp/runs/base/{s}/disk.txt").read().split()
    reb = json.load(open(f"/tmp/runs/base/{s}/rebuild.json"))
    out.append(f"| v2 | {s} | {b['rss_warm_mib']:.0f} | {b['peak_rss_mib']:.0f} | {b.get('go_heap_mib',0):.0f} | see README | {reb.get('peak_rss_mib',0):.0f} | {reb.get('rebuild_s',0):.1f} | {b['cold_all_ms']:.0f} | {sum(v[0] for k,v in t.items() if k.endswith('30d')):.0f} | - |")
for st in STEPS:
    for s in ("1m", "10m"):
        d = load(st, s)
        if not d:
            continue
        out.append(f"| {st} | {s} | {d['warm_rss']:.0f} | {d['peak_rss']:.0f} | {d['go_heap']:.0f} | {d['parts_mib']:.0f} | {d['rebuild_peak']:.0f} | {d['rebuild_s']:.1f} | {d['cold_all_ms']:.0f} | {d['sum30']:.0f} | {len(d['result_diffs'])} of {d['n_results']} |")
out.append("\n# p50 / p95 per query, ms\n")
for s in ("1m", "10m"):
    out.append(f"\n## {s}\n")
    cols = [c for c in STEPS if load(c, s)]
    out.append("| query | v2 | " + " | ".join(cols) + " |")
    out.append("|---|---|" + "---|" * len(cols))
    for q in sorted(base[s]["timings"]):
        row = [q, "%.1f / %.1f" % tuple(base[s]["timings"][q][:2])]
        for c in cols:
            row.append("%.1f / %.1f" % tuple(load(c, s)["timings"][q][:2]))
        out.append("| " + " | ".join(row) + " |")
open(f"{ROOT}/results/steps/table.md", "w").write("\n".join(out) + "\n")
print("\n".join(out[:16]))
