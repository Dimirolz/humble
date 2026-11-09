#!/usr/bin/env python3
"""Cost table for the DO log mode from the virtual replays (scripts/do-load.ts day lines).
For each run: the busiest day (max over the 30 days; for the bursty run the burst day) of every billed
dimension against the Workers Free daily limits, and the month totals for the monthly ones (R2).
  python3 scripts/do-cost-table.py NAME=FILE.days.jsonl ... [--views V] [--view-req R] [--view-rows N]
--views: dashboard views per day added on top (each: 1 Worker request + R DO requests + N rows read)."""
import json, sys
args = [a for a in sys.argv[1:] if "=" in a and not a.startswith("--")]
opt = lambda k, d: float(sys.argv[sys.argv.index(k) + 1]) if k in sys.argv else d
views, view_req, view_rows = opt("--views", 0), opt("--view-req", 1), opt("--view-rows", 0)
LIM = {"worker_req": 100_000, "do_req": 100_000, "rows_written": 100_000, "rows_read": 5_000_000, "gb_s": 13_000}
out = {}
for a in args:
    name, f = a.split("=", 1)
    alld = [json.loads(l) for l in open(f) if l.strip()]
    # a day whose object was re-instantiated mid-day (local workerd eviction) has partial in-memory counters: skip it
    days = [d for d in alld if d["ingest_requests"] == d["events"]] or alld
    skipped = len(alld) - len(days)
    def per(d):
        return {
            "events": d["events"],
            "worker_req": d["events"] + views,
            "do_req": d["requests"] + views * view_req,
            "rows_written": d["sql"]["rows_written"] + d["set_alarms"],
            "rows_read": d["sql"]["rows_read"] + views * view_rows,
            "gb_s_g0": d["active_ms"]["0"] / 1000 * 0.125,
            "gb_s_g25": d["active_ms"]["25"] / 1000 * 0.125,
            "alarm_core_p95": d["alarm_core_ms_p95"], "alarm_core_max": d["alarm_core_ms_max"], "alarm_over10": d["alarm_core_ms_over10"],
            "flushes": d["flushes"], "max_batch": d["max_batch"], "wakes": d["wakes"],
        }
    P = [per(d) for d in days]
    mx = {k: max(p[k] for p in P) for k in P[0]}
    mean = {k: sum(p[k] for p in P) / len(P) for k in P[0]}
    r2a = round(sum(d["sql"].get("r2_a", 0) for d in days) / len(days) * 30)
    r2b = round(sum(d["sql"].get("r2_b", 0) for d in days) / len(days) * 30)
    obj = sum(d["sql"].get("obj_bytes_written", 0) for d in days)
    use = {k: mx["gb_s_g25" if k == "gb_s" else k] / LIM[k] for k in LIM}
    binding = max(use, key=use.get)
    out[name] = {"days": len(days), "skipped_partial_days": skipped, "month_events": sum(d["events"] for d in alld), "max": mx, "mean": {k: round(v, 1) for k, v in mean.items()},
                 "r2_class_a_month": r2a, "r2_class_b_month": r2b, "db_bytes_end": days[-1].get("db_bytes"), "do_blob_bytes_written": obj,
                 "use_of_limit": {k: round(v, 3) for k, v in use.items()}, "binding": binding}
for n, o in out.items():
    m = o["max"]
    print(f"{n:10} ev/mo {o['month_events']:>9,}  max/day: worker {m['worker_req']:>7,.0f} do {m['do_req']:>7,.0f} w {m['rows_written']:>7,.0f} r {m['rows_read']:>9,.0f} "
          f"GB-s {m['gb_s_g0']:>7,.0f}..{m['gb_s_g25']:>7,.0f}  p95 {m['alarm_core_p95']} max {m['alarm_core_max']} >10ms {m['alarm_over10']}  "
          f"R2 A {o['r2_class_a_month']:,} B {o['r2_class_b_month']:,}  db {o['db_bytes_end'] or 0:,}  binding {o['binding']} {o['use_of_limit'][o['binding']]:.0%}  (days {o['days']}, skipped {o['skipped_partial_days']})")
json.dump(out, open("/dev/stderr", "w"), indent=1)
