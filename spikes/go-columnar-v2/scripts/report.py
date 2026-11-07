#!/usr/bin/env python3
"""report.py RESULTS_DIR...: cross-engine comparison and markdown tables."""
import json, os, sys

def load(d, n):
    p = os.path.join(d, n + ".json")
    return json.load(open(p)) if os.path.exists(p) else {}

def norm(v):
    if isinstance(v, dict):
        v = dict(v)
        if v.get("Bucket"):
            v["Key"] = ""
        return {k: norm(x) for k, x in v.items()}
    if isinstance(v, list):
        return [norm(x) for x in v]
    return v

for d in sys.argv[1:]:
    own, duck = load(d, "own_queries"), load(d, "duck_queries")
    print(f"\n### {d}\n")
    bad = 0
    ro, rd = own.get("results", {}), duck.get("results", {})
    extra = (load(d, "own_lifecycle").get("results", {}), load(d, "duck_lifecycle").get("results", {}))
    ro = dict(ro, **extra[0]); rd = dict(rd, **extra[1])
    for k in sorted(set(ro) | set(rd)):
        if norm(ro.get(k)) != norm(rd.get(k)):
            bad += 1
            if bad <= 5:
                print("DIFF", k, "\n own ", json.dumps(ro.get(k))[:400], "\n duck", json.dumps(rd.get(k))[:400])
    print(f"Cross-engine exact comparison: {len(set(ro)|set(rd))} result sets, {bad} differ.\n")
    oi, di = load(d, "own_ingest"), load(d, "duck_ingest")
    print("| metric | own | DuckDB |\n|---|---|---|")
    def row(n, a, b): print(f"| {n} | {a} | {b} |")
    if oi and di:
        od, dd, ol, dl = load(d, "own_disk"), load(d, "duck_disk"), load(d, "own_lifecycle"), load(d, "duck_lifecycle")
        row("events", oi["events"], di["events"])
        row("ingest to ack (1000/commit), s", f'{oi["ack_s"]:.1f}', f'{di["ack_s"]:.1f}')
        row("k events/s to ack", f'{oi["events"]/oi["ack_s"]/1000:.0f}', f'{di["events"]/di["ack_s"]/1000:.0f}')
        row("derive sessions / final compaction, s", f'{oi["final_compact_s"]:.1f}', f'{di["materialize_s"]:.1f} (+{di["checkpoint_s"]:.1f} checkpoint)')
        row("total ingest to queryable, s", f'{oi["total_s"]:.1f}', f'{di["total_s"]:.1f}')
        row("peak RSS ingest, MiB", f'{oi["peak_rss_mib"]:.0f}', f'{di["peak_rss_mib"]:.0f}')
        row("on disk, MiB", f'{(od["log"]+od["parts"])/2**20:.0f} (log {od["log"]/2**20:.0f}, parts {od["parts"]/2**20:.0f})', f'{dd["db"]/2**20:.0f}')
        oc, dc, ow, dw = load(d, "own_open_cold"), load(d, "duck_open_cold"), load(d, "own_open_warm"), load(d, "duck_open_warm")
        row("cold open, ms", f'{oc["open_ms"]:.0f}', f'{dc["open_ms"]:.0f}')
        row("cold first query, ms", f'{oc["first_query_ms"]:.0f}', f'{dc["first_query_ms"]:.0f}')
        row("warm open, ms", f'{ow["open_ms"]:.0f}', f'{dw["open_ms"]:.0f}')
        row("RSS after open, MiB", f'{oc["rss_open_mib"]:.0f}', f'{dc["rss_open_mib"]:.0f}')
        row("RSS warm after all queries, MiB", f'{own["rss_warm_mib"]:.0f}', f'{duck["rss_warm_mib"]:.0f}')
        row("all queries once from cold, ms", f'{own["cold_all_ms"]:.0f}', f'{duck["cold_all_ms"]:.0f}')
        of, df = load(d, "own_flush"), load(d, "duck_flush")
        row("flush 1000 events, p50/p95 ms", f'{of["append_p50_ms"]:.1f} / {of["append_p95_ms"]:.1f}', f'{df["append_p50_ms"]:.1f} / {df["append_p95_ms"]:.1f}')
        row("same + 600 session UPDATEs, p50/p95 ms", "no updates exist", f'{df["with_updates_p50_ms"]:.0f} / {df["with_updates_p95_ms"]:.0f}')
        row("first query after a flush, top pages of newest day, p50/p95 ms", f'{of["query_after_flush_p50_ms"]:.1f} / {of["query_after_flush_p95_ms"]:.1f}', "needs re-materialize")
        row("newest-day compaction p50/p95, ms", f'{of["newest_day_compact_p50_ms"]:.0f} / {of["newest_day_compact_p95_ms"]:.0f}', "-")
        row("sessions on the fly for one site (window functions), ms", "-", f'{df["sessions_on_the_fly_ms"]:.0f}')
        s = load(d, "own_small")
        if s: row("2000 small batches (100k events, 16 clients): ingest / compact, s", f'{s["ingest_16_clients_s"]:.1f} / {s["compact_s"]:.2f}', "-")
        r = load(d, "own_rebuild")
        if r: row("rebuild from log, s (peak RSS MiB)", f'{r["rebuild_s"]:.1f} ({r["peak_rss_mib"]:.0f})', "n/a; re-materialize above")
        row("retention drop / delete site, ms", f'{ol.get("retention_ms",0):.0f} / {ol.get("delete_site_ms",0):.0f}', f'{dl.get("retention_ms",0):.0f} / {dl.get("delete_site_ms",0):.0f}')
        row("physical erase, ms", f'{ol.get("log_gc_ms",0):.0f} (log GC)', f'{dl.get("rematerialize_ms",0)+dl.get("checkpoint_ms",0):.0f} (re-materialize + checkpoint)')
    to, td = own.get("timings", {}), duck.get("timings", {})
    print("\n| query | own p50 / p95 ms | DuckDB p50 / p95 ms |\n|---|---|---|")
    for k in sorted(set(to) | set(td), key=lambda k: (k.split("/")[-1], k)):
        a, b = to.get(k), td.get(k)
        print(f"| {k} | {a[0]:.1f} / {a[1]:.1f} | {b[0]:.1f} / {b[1]:.1f} |" if a and b else f"| {k} | {a} | {b} |")
    for suf in ("7d", "30d"):
        sa = sum(v[0] for k, v in to.items() if k.endswith(suf)); sb = sum(v[0] for k, v in td.items() if k.endswith(suf))
        print(f"| **sum of p50, {suf}** | **{sa:.0f}** | **{sb:.0f}** |")
