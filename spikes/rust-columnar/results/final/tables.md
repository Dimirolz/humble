Medians over repetitions; Rust B = rsBfinal. t4 = 4 cores, t1 = pinned to one core (GOMAXPROCS=1 / HSTORE_THREADS=1).

### Ingest (generator in a separate process: a pre-generated stream file on stdin)

| metric | 1m t4 Go v3 | 1m t4 Rust A | 1m t4 Rust B | 1m t1 Go v3 | 1m t1 Rust A | 1m t1 Rust B | 10m t4 Go v3 | 10m t4 Rust A | 10m t4 Rust B | 10m t1 Go v3 | 10m t1 Rust A | 10m t1 Rust B |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| events/s (acked, fsync) | 161,931 | 142,456 | 157,025 | 125,858 | 137,808 | 139,449 | 154,916 | 158,938 | 187,296 | 128,481 | 139,059 | 145,958 |
| ack time s | 6.6 | 7.7 | 6.8 | 8.6 | 7.8 | 7.7 | 71.1 | 69.8 | 59.1 | 86.2 | 80.0 | 76.0 |
| peak RSS MiB (ingest process) | 276 | 308 | 293 | 294 | 318 | 252 | 355 | 380 | 341 | 394 | 384 | 266 |
| log MiB | 58.2 | 58.3 | 58.3 | 58.2 | 58.3 | 58.3 | 433 | 433 | 433 | 433 | 433 | 433 |
| parts MiB | 31.2 | 31.2 | 31.2 | 31.2 | 31.2 | 31.2 | 272 | 272 | 272 | 272 | 272 | 272 |

### Rebuild

| metric | 1m t4 Go v3 | 1m t4 Rust A | 1m t4 Rust B | 1m t1 Go v3 | 1m t1 Rust A | 1m t1 Rust B | 10m t4 Go v3 | 10m t4 Rust A | 10m t4 Rust B | 10m t1 Go v3 | 10m t1 Rust A | 10m t1 Rust B |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| rebuild s | 2.6 | 2.6 | 3.1 | 3.3 | 3.5 | 3.8 | 19.4 | 16.9 | 21.2 | 33.2 | 29.4 | 32.4 |
| rebuild peak RSS MiB | 367 | 332 | 231 | 296 | 358 | 230 | 389 | 464 | 317 | 363 | 413 | 244 |

### Queries

| metric | 1m t4 Go v3 | 1m t4 Rust A | 1m t4 Rust B | 1m t1 Go v3 | 1m t1 Rust A | 1m t1 Rust B | 10m t4 Go v3 | 10m t4 Rust A | 10m t4 Rust B | 10m t1 Go v3 | 10m t1 Rust A | 10m t1 Rust B |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 30-day dashboard sum of p50, ms | 85.3 | 73.0 | 75.3 | 184 | 150 | 133 | 568 | 442 | 407 | 1,653 | 1,315 | 1,098 |
| all 49 specs, sum of p50, ms | 112 | 95.5 | 100 | 230 | 188 | 167 | 759 | 616 | 560 | 2,060 | 1,627 | 1,369 |
| cold first pass of 49 specs, ms | 166 | 131 | 130 | 312 | 231 | 210 | 1,006 | 789 | 690 | 2,446 | 1,817 | 1,571 |
| warm RSS after dashboard, MiB | 35.0 | 84.7 | 51.3 | 29.6 | 49.3 | 24.3 | 98.6 | 177 | 112 | 88.4 | 74.8 | 48.3 |
| warm RSS after +300 random, MiB | 57.4 | 125 | 82.4 | 45.1 | 85.6 | 52.9 | 161 | 266 | 165 | 127 | 152 | 106 |
|   of which anonymous, MiB | 52.8 | 123 | 80.1 | 40.5 | 83.5 | 50.6 | 156 | 264 | 163 | 122 | 150 | 103 |
|   of which file-backed, MiB | 4.6 | 2.1 | 2.3 | 4.6 | 2.1 | 2.3 | 4.6 | 2.1 | 2.3 | 4.6 | 2.1 | 2.3 |
| peak RSS of the query process, MiB | 82.4 | 141 | 93.0 | 70.7 | 99.5 | 62.9 | 200 | 280 | 177 | 157 | 165 | 113 |

### Open

| metric | 1m t4 Go v3 | 1m t4 Rust A | 1m t4 Rust B | 10m t4 Go v3 | 10m t4 Rust A | 10m t4 Rust B |
|---|---|---|---|---|---|---|
| open ms (cold cache) | 339 | 295 | 263 | 241 | 192 | 224 |
| first query ms (cold) | 74.7 | 74.7 | 72.7 | 346 | 282 | 364 |
| open ms (warm cache) | 222 | 182 | 142 | 143 | 75.6 | 62.0 |
| RSS after open + first query, MiB | 63.2 | 46.3 | 35.8 | 54.6 | 68.5 | 48.0 |

### Heap and allocations (dashboard, 4 cores)

| metric | 1m t4 Go v3 | 1m t4 Rust A | 1m t4 Rust B | 10m t4 Go v3 | 10m t4 Rust A | 10m t4 Rust B |
|---|---|---|---|---|---|---|
| allocations, dashboard cold pass | 72,408 | 63,190 | 63,027 | 345,132 | 154,270 | 154,161 |
| allocated MiB, cold pass | 89.2 | 71.4 | 70.8 | 553 | 432 | 430 |
| allocations, warm pass | 74,309 | 60,118 | 60,000 | 340,274 | 149,056 | 149,122 |
| allocated MiB, warm pass | 72.5 | 50.7 | 50.5 | 453 | 317 | 321 |
| live heap, MiB (Go: live after last GC; Rust: allocated - freed) | 12.4 | 13.7 | 13.7 | 48.9 | 53.9 | 54.4 |

### Result equality (349 results: 49 specs + 300 random queries, JSON-equal to the first engine)

- `queries-equal/1m/go+rsA`: t4_rsA: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ
- `queries-equal/10m/go+rsA`: t4_rsA: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ
- `queries-equal/1m/go+rsA+rsB+rsBpgo+rsBnommap+rsBnommappgo`: t4_rsA: 349 compared, 0 differ, t4_rsB: 349 compared, 0 differ, t4_rsBpgo: 349 compared, 0 differ, t4_rsBnommap: 349 compared, 0 differ, t4_rsBnommappgo: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ, t1_rsB: 349 compared, 0 differ, t1_rsBpgo: 349 compared, 0 differ, t1_rsBnommap: 349 compared, 0 differ, t1_rsBnommappgo: 349 compared, 0 differ
- `queries-equal/10m/go+rsA+rsB+rsBpgo+rsBnommap+rsBnommappgo`: t4_rsA: 349 compared, 0 differ, t4_rsB: 349 compared, 0 differ, t4_rsBpgo: 349 compared, 0 differ, t4_rsBnommap: 349 compared, 0 differ, t4_rsBnommappgo: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ, t1_rsB: 349 compared, 0 differ, t1_rsBpgo: 349 compared, 0 differ, t1_rsBnommap: 349 compared, 0 differ, t1_rsBnommappgo: 349 compared, 0 differ
- `queries-equal/1m/rsA+rsAbucket+rsAkernel+rsAsimd+rsAwidths+rsAmmap+rsAlto`: t4_rsAbucket: 349 compared, 0 differ, t4_rsAkernel: 349 compared, 0 differ, t4_rsAsimd: 349 compared, 0 differ, t4_rsAwidths: 349 compared, 0 differ, t4_rsAmmap: 349 compared, 0 differ, t4_rsAlto: 349 compared, 0 differ
- `queries-equal/10m/rsA+rsAbucket+rsAkernel+rsAsimd+rsAwidths+rsAmmap+rsAlto`: t4_rsAbucket: 349 compared, 0 differ, t4_rsAkernel: 349 compared, 0 differ, t4_rsAsimd: 349 compared, 0 differ, t4_rsAwidths: 349 compared, 0 differ, t4_rsAmmap: 349 compared, 0 differ, t4_rsAlto: 349 compared, 0 differ
- `queries-equal/1m/rsA+rsAmusl+rsAmipurge+rsAje+rsAglibc`: t4_rsAmusl: 349 compared, 0 differ, t4_rsAmipurge: 349 compared, 0 differ, t4_rsAje: 349 compared, 0 differ, t4_rsAglibc: 349 compared, 0 differ
- `queries-equal/10m/rsA+rsAmusl+rsAmipurge+rsAje+rsAglibc`: t4_rsAmusl: 349 compared, 0 differ, t4_rsAmipurge: 349 compared, 0 differ, t4_rsAje: 349 compared, 0 differ, t4_rsAglibc: 349 compared, 0 differ
- `queries-equal/1m/go+rsA+rsBfinal`: t4_rsA: 349 compared, 0 differ, t4_rsBfinal: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ, t1_rsBfinal: 349 compared, 0 differ
- `queries-equal/10m/go+rsA+rsBfinal`: t4_rsA: 349 compared, 0 differ, t4_rsBfinal: 349 compared, 0 differ, t1_rsA: 349 compared, 0 differ, t1_rsBfinal: 349 compared, 0 differ
- `check/1m`: {"cmpdirs_go_rsA": {"manifest_equal": true, "parts": 171, "parts_differing": null}, "verify_go": "ok: 171 parts equal a rebuild at watermark 1121589", "verify_rsA": "ok: 171 parts equal a rebuild at watermark 1121589"}
- `check/10m`: {"cmpdirs_go_rsA": {"manifest_equal": true, "parts": 171, "parts_differing": null}, "verify_go": "ok: 171 parts equal a rebuild at watermark 11212096", "verify_rsA": "ok: 171 parts equal a rebuild at watermark 11212096"}
- `hc/check`: {"cmpdirs": {"manifest_equal": true, "parts": 171, "parts_differing": null}}

### Per-query p50 / p95 ms, 1m, 4 thread(s)

| query | Go v3 p50 | Go v3 p95 | Rust A p50 | Rust A p95 | Rust B p50 | Rust B p95 | A/Go | B/Go |
|---|---|---|---|---|---|---|---|---|
| compare/30d | 2.81 | 3.95 | 1.80 | 2.21 | 1.66 | 1.91 | 0.64x | 0.59x |
| compare/7d | 1.37 | 2.39 | 1.07 | 1.27 | 0.93 | 1.11 | 0.78x | 0.68x |
| entry_pages/30d | 7.51 | 8.71 | 7.97 | 8.39 | 8.07 | 9.29 | 1.06x | 1.07x |
| entry_pages/7d | 1.68 | 2.59 | 1.50 | 1.81 | 1.71 | 2.30 | 0.89x | 1.02x |
| events_by_name/30d | 0.46 | 0.89 | 0.41 | 0.53 | 0.46 | 0.61 | 0.88x | 1.01x |
| events_by_name/7d | 0.36 | 0.64 | 0.29 | 0.39 | 0.36 | 0.47 | 0.81x | 0.99x |
| exit_pages/30d | 7.46 | 8.96 | 8.05 | 9.63 | 7.82 | 10.17 | 1.08x | 1.05x |
| exit_pages/7d | 1.65 | 2.42 | 1.57 | 1.88 | 1.74 | 2.54 | 0.95x | 1.06x |
| filter_contains/30d | 2.88 | 3.08 | 2.02 | 2.28 | 2.47 | 3.07 | 0.70x | 0.86x |
| filter_contains/7d | 0.85 | 1.02 | 0.60 | 0.74 | 0.90 | 1.01 | 0.71x | 1.06x |
| filter_country_path/30d | 4.04 | 4.99 | 2.43 | 3.24 | 2.98 | 4.05 | 0.60x | 0.74x |
| filter_country_path/7d | 1.16 | 1.46 | 0.71 | 0.79 | 1.00 | 1.15 | 0.61x | 0.86x |
| filter_entry/30d | 5.32 | 6.74 | 5.95 | 6.22 | 5.88 | 7.82 | 1.12x | 1.10x |
| filter_entry/7d | 1.37 | 2.03 | 1.22 | 1.51 | 1.42 | 1.59 | 0.89x | 1.04x |
| funnel_3/30d | 3.36 | 3.76 | 3.09 | 4.30 | 3.13 | 3.61 | 0.92x | 0.93x |
| funnel_3/7d | 1.06 | 1.46 | 1.14 | 1.48 | 1.01 | 1.21 | 1.07x | 0.95x |
| prop_plan/30d | 5.20 | 8.34 | 1.76 | 2.22 | 1.97 | 2.18 | 0.34x | 0.38x |
| prop_plan/7d | 1.22 | 2.04 | 0.73 | 0.84 | 0.71 | 0.87 | 0.60x | 0.58x |
| realtime | 0.23 | 0.27 | 0.20 | 0.25 | 0.17 | 0.21 | 0.85x | 0.72x |
| retention/30d | 5.82 | 7.59 | 5.91 | 6.41 | 6.01 | 7.27 | 1.02x | 1.03x |
| retention/7d | 1.98 | 2.80 | 1.80 | 2.15 | 1.92 | 2.28 | 0.91x | 0.97x |
| series_day/30d | 5.28 | 7.02 | 4.92 | 6.66 | 4.44 | 4.70 | 0.93x | 0.84x |
| series_day/7d | 1.52 | 2.18 | 1.47 | 1.77 | 1.38 | 1.60 | 0.96x | 0.90x |
| series_hour/30d | 6.24 | 8.27 | 6.33 | 8.02 | 6.57 | 7.69 | 1.01x | 1.05x |
| series_hour/7d | 1.70 | 1.96 | 1.79 | 2.19 | 1.95 | 2.28 | 1.06x | 1.15x |
| series_week/30d | 2.11 | 2.97 | 1.55 | 1.85 | 1.48 | 1.84 | 0.73x | 0.70x |
| series_week/7d | 0.99 | 1.36 | 0.81 | 0.98 | 0.86 | 1.04 | 0.81x | 0.87x |
| top_browsers/30d | 1.74 | 2.52 | 1.19 | 1.36 | 1.20 | 1.35 | 0.69x | 0.69x |
| top_browsers/7d | 0.78 | 1.27 | 0.63 | 0.75 | 0.76 | 0.89 | 0.81x | 0.98x |
| top_cities/30d | 3.12 | 3.92 | 2.11 | 2.41 | 2.22 | 3.08 | 0.68x | 0.71x |
| top_cities/7d | 1.10 | 1.61 | 0.70 | 0.84 | 0.87 | 1.01 | 0.64x | 0.80x |
| top_countries/30d | 1.77 | 2.44 | 1.07 | 1.17 | 1.22 | 1.42 | 0.60x | 0.69x |
| top_countries/7d | 0.77 | 1.04 | 0.60 | 0.72 | 0.73 | 0.82 | 0.78x | 0.95x |
| top_devices/30d | 1.71 | 2.48 | 1.03 | 1.17 | 1.17 | 1.64 | 0.61x | 0.68x |
| top_devices/7d | 0.78 | 1.31 | 0.59 | 0.65 | 0.72 | 1.04 | 0.75x | 0.93x |
| top_os/30d | 1.50 | 2.20 | 0.91 | 1.04 | 1.06 | 1.31 | 0.61x | 0.71x |
| top_os/7d | 0.77 | 1.15 | 0.56 | 0.64 | 0.77 | 0.86 | 0.74x | 1.00x |
| top_pages/30d | 10.43 | 13.15 | 10.50 | 11.32 | 10.49 | 11.92 | 1.01x | 1.01x |
| top_pages/7d | 2.37 | 3.06 | 1.93 | 2.66 | 1.99 | 2.48 | 0.81x | 0.84x |
| top_referrers/30d | 2.41 | 3.34 | 1.72 | 1.84 | 1.73 | 2.15 | 0.71x | 0.72x |
| top_referrers/7d | 0.81 | 1.20 | 0.57 | 0.77 | 0.75 | 0.87 | 0.70x | 0.92x |
| totals/30d | 2.01 | 2.97 | 1.16 | 1.41 | 0.98 | 1.27 | 0.58x | 0.49x |
| totals/7d | 0.69 | 1.25 | 0.53 | 0.59 | 0.46 | 0.67 | 0.76x | 0.67x |
| utm_campaign/30d | 0.75 | 1.49 | 0.51 | 0.64 | 0.79 | 0.92 | 0.69x | 1.06x |
| utm_campaign/7d | 0.43 | 0.70 | 0.31 | 0.43 | 0.57 | 0.65 | 0.71x | 1.32x |
| utm_medium/30d | 0.64 | 0.95 | 0.43 | 0.49 | 0.75 | 0.84 | 0.67x | 1.16x |
| utm_medium/7d | 0.39 | 0.57 | 0.29 | 0.35 | 0.56 | 0.67 | 0.75x | 1.43x |
| utm_source/30d | 0.66 | 1.01 | 0.45 | 0.54 | 0.72 | 0.83 | 0.69x | 1.09x |
| utm_source/7d | 0.40 | 0.53 | 0.30 | 0.38 | 0.56 | 0.70 | 0.75x | 1.38x |

### Per-query p50 / p95 ms, 1m, 1 thread(s)

| query | Go v3 p50 | Go v3 p95 | Rust A p50 | Rust A p95 | Rust B p50 | Rust B p95 | A/Go | B/Go |
|---|---|---|---|---|---|---|---|---|
| compare/30d | 3.37 | 5.77 | 2.19 | 3.15 | 2.08 | 2.49 | 0.65x | 0.62x |
| compare/7d | 1.72 | 2.29 | 1.36 | 1.76 | 1.22 | 1.35 | 0.79x | 0.71x |
| entry_pages/30d | 11.20 | 22.62 | 10.42 | 20.98 | 9.53 | 20.14 | 0.93x | 0.85x |
| entry_pages/7d | 2.25 | 3.40 | 2.10 | 2.38 | 1.93 | 2.39 | 0.94x | 0.86x |
| events_by_name/30d | 0.92 | 1.50 | 0.84 | 0.98 | 0.82 | 1.06 | 0.92x | 0.89x |
| events_by_name/7d | 0.42 | 0.74 | 0.35 | 0.41 | 0.36 | 0.44 | 0.84x | 0.84x |
| exit_pages/30d | 11.46 | 22.81 | 10.39 | 20.76 | 9.46 | 19.87 | 0.91x | 0.83x |
| exit_pages/7d | 2.33 | 3.81 | 2.08 | 2.33 | 1.95 | 2.17 | 0.89x | 0.84x |
| filter_contains/30d | 10.35 | 21.64 | 6.96 | 16.71 | 5.90 | 16.38 | 0.67x | 0.57x |
| filter_contains/7d | 2.37 | 2.54 | 1.65 | 1.83 | 1.49 | 1.63 | 0.70x | 0.63x |
| filter_country_path/30d | 14.57 | 25.16 | 8.25 | 18.97 | 7.33 | 17.73 | 0.57x | 0.50x |
| filter_country_path/7d | 3.35 | 3.93 | 1.89 | 2.07 | 1.75 | 2.09 | 0.56x | 0.52x |
| filter_entry/30d | 11.39 | 22.15 | 10.01 | 20.43 | 9.14 | 19.30 | 0.88x | 0.80x |
| filter_entry/7d | 2.52 | 3.56 | 2.17 | 2.43 | 1.84 | 2.10 | 0.86x | 0.73x |
| funnel_3/30d | 12.49 | 22.77 | 11.27 | 21.85 | 10.43 | 20.64 | 0.90x | 0.84x |
| funnel_3/7d | 2.93 | 3.03 | 2.67 | 3.51 | 2.47 | 2.91 | 0.91x | 0.84x |
| prop_plan/30d | 15.60 | 26.35 | 5.95 | 15.62 | 5.29 | 15.32 | 0.38x | 0.34x |
| prop_plan/7d | 3.34 | 5.98 | 1.46 | 1.57 | 1.30 | 1.51 | 0.44x | 0.39x |
| realtime | 0.23 | 0.26 | 0.19 | 0.23 | 0.17 | 0.26 | 0.85x | 0.73x |
| retention/30d | 15.29 | 25.66 | 12.74 | 22.95 | 12.49 | 23.22 | 0.83x | 0.82x |
| retention/7d | 3.87 | 5.58 | 3.20 | 3.55 | 3.33 | 4.28 | 0.83x | 0.86x |
| series_day/30d | 18.82 | 30.43 | 18.04 | 28.41 | 12.41 | 23.01 | 0.96x | 0.66x |
| series_day/7d | 4.28 | 14.09 | 4.17 | 4.61 | 2.86 | 3.08 | 0.97x | 0.67x |
| series_hour/30d | 19.75 | 30.69 | 19.48 | 30.24 | 16.52 | 27.12 | 0.99x | 0.84x |
| series_hour/7d | 4.41 | 5.53 | 4.49 | 14.04 | 3.73 | 13.85 | 1.02x | 0.85x |
| series_week/30d | 4.32 | 5.22 | 3.88 | 4.52 | 3.12 | 3.65 | 0.90x | 0.72x |
| series_week/7d | 1.44 | 2.12 | 1.26 | 1.61 | 1.03 | 1.17 | 0.87x | 0.72x |
| top_browsers/30d | 2.37 | 3.29 | 1.72 | 2.01 | 1.65 | 1.91 | 0.73x | 0.69x |
| top_browsers/7d | 0.83 | 1.14 | 0.69 | 0.80 | 0.66 | 0.75 | 0.84x | 0.80x |
| top_cities/30d | 3.99 | 14.11 | 3.03 | 3.27 | 2.84 | 3.35 | 0.76x | 0.71x |
| top_cities/7d | 1.14 | 1.82 | 0.88 | 0.93 | 0.84 | 0.88 | 0.77x | 0.74x |
| top_countries/30d | 2.23 | 3.09 | 1.74 | 1.83 | 1.66 | 1.84 | 0.78x | 0.74x |
| top_countries/7d | 0.85 | 1.22 | 0.70 | 0.76 | 0.67 | 0.73 | 0.83x | 0.78x |
| top_devices/30d | 2.10 | 2.77 | 1.66 | 1.95 | 1.55 | 1.83 | 0.79x | 0.74x |
| top_devices/7d | 0.79 | 1.14 | 0.67 | 0.71 | 0.63 | 0.76 | 0.84x | 0.79x |
| top_os/30d | 1.99 | 2.92 | 1.68 | 1.86 | 1.56 | 1.64 | 0.85x | 0.79x |
| top_os/7d | 0.82 | 1.20 | 0.69 | 0.75 | 0.66 | 0.71 | 0.84x | 0.80x |
| top_pages/30d | 14.72 | 30.78 | 12.75 | 23.29 | 12.23 | 22.66 | 0.87x | 0.83x |
| top_pages/7d | 2.54 | 4.52 | 2.45 | 2.72 | 2.30 | 2.56 | 0.97x | 0.91x |
| top_referrers/30d | 2.90 | 5.11 | 2.33 | 2.57 | 2.31 | 2.92 | 0.80x | 0.80x |
| top_referrers/7d | 0.82 | 1.46 | 0.69 | 0.78 | 0.68 | 0.74 | 0.84x | 0.83x |
| totals/30d | 2.24 | 3.00 | 1.55 | 1.95 | 1.43 | 1.75 | 0.69x | 0.64x |
| totals/7d | 0.78 | 1.21 | 0.63 | 0.74 | 0.53 | 0.60 | 0.81x | 0.68x |
| utm_campaign/30d | 1.15 | 1.75 | 1.04 | 1.19 | 1.06 | 1.20 | 0.90x | 0.92x |
| utm_campaign/7d | 0.46 | 0.61 | 0.39 | 0.42 | 0.41 | 0.47 | 0.86x | 0.89x |
| utm_medium/30d | 1.04 | 1.68 | 0.93 | 1.06 | 0.96 | 1.08 | 0.90x | 0.92x |
| utm_medium/7d | 0.42 | 0.61 | 0.37 | 0.43 | 0.39 | 0.44 | 0.88x | 0.93x |
| utm_source/30d | 1.07 | 1.89 | 0.96 | 1.03 | 0.97 | 1.10 | 0.89x | 0.91x |
| utm_source/7d | 0.44 | 0.62 | 0.38 | 0.42 | 0.40 | 0.45 | 0.88x | 0.91x |

### Per-query p50 / p95 ms, 10m, 4 thread(s)

| query | Go v3 p50 | Go v3 p95 | Rust A p50 | Rust A p95 | Rust B p50 | Rust B p95 | A/Go | B/Go |
|---|---|---|---|---|---|---|---|---|
| compare/30d | 26.09 | 39.06 | 17.29 | 21.86 | 15.03 | 16.60 | 0.66x | 0.58x |
| compare/7d | 12.97 | 16.68 | 10.87 | 14.82 | 9.04 | 9.69 | 0.84x | 0.70x |
| entry_pages/30d | 21.36 | 25.32 | 19.50 | 21.72 | 18.66 | 27.68 | 0.91x | 0.87x |
| entry_pages/7d | 6.97 | 8.62 | 6.48 | 8.45 | 6.24 | 7.55 | 0.93x | 0.90x |
| events_by_name/30d | 3.88 | 5.60 | 3.11 | 4.00 | 2.75 | 3.26 | 0.80x | 0.71x |
| events_by_name/7d | 2.75 | 4.25 | 2.26 | 3.77 | 2.08 | 2.65 | 0.82x | 0.75x |
| exit_pages/30d | 21.59 | 23.78 | 19.80 | 25.89 | 18.61 | 21.64 | 0.92x | 0.86x |
| exit_pages/7d | 6.82 | 8.13 | 6.25 | 7.06 | 6.37 | 7.08 | 0.92x | 0.93x |
| filter_contains/30d | 27.08 | 33.83 | 17.55 | 25.91 | 16.57 | 20.95 | 0.65x | 0.61x |
| filter_contains/7d | 6.85 | 12.17 | 5.43 | 6.91 | 5.07 | 6.09 | 0.79x | 0.74x |
| filter_country_path/30d | 37.97 | 45.38 | 21.62 | 29.27 | 21.36 | 27.62 | 0.57x | 0.56x |
| filter_country_path/7d | 9.70 | 13.07 | 6.49 | 8.31 | 6.22 | 9.13 | 0.67x | 0.64x |
| filter_entry/30d | 32.37 | 41.02 | 27.84 | 34.62 | 25.00 | 30.84 | 0.86x | 0.77x |
| filter_entry/7d | 7.17 | 9.36 | 8.34 | 8.65 | 6.84 | 8.36 | 1.16x | 0.96x |
| funnel_3/30d | 32.61 | 44.29 | 29.45 | 37.09 | 27.49 | 36.82 | 0.90x | 0.84x |
| funnel_3/7d | 8.36 | 10.03 | 8.09 | 10.72 | 7.36 | 8.71 | 0.97x | 0.88x |
| prop_plan/30d | 39.80 | 53.82 | 15.83 | 18.35 | 14.38 | 23.40 | 0.40x | 0.36x |
| prop_plan/7d | 10.02 | 14.08 | 4.45 | 5.41 | 4.11 | 5.07 | 0.44x | 0.41x |
| realtime | 2.26 | 2.52 | 1.92 | 2.21 | 1.65 | 2.78 | 0.85x | 0.73x |
| retention/30d | 61.64 | 72.08 | 53.54 | 62.53 | 53.21 | 64.14 | 0.87x | 0.86x |
| retention/7d | 18.27 | 21.55 | 17.54 | 21.86 | 18.07 | 22.60 | 0.96x | 0.99x |
| series_day/30d | 54.26 | 73.20 | 50.65 | 57.50 | 40.51 | 48.80 | 0.93x | 0.75x |
| series_day/7d | 15.15 | 19.74 | 13.37 | 22.60 | 9.80 | 12.81 | 0.88x | 0.65x |
| series_hour/30d | 56.22 | 69.21 | 53.92 | 60.07 | 46.03 | 60.21 | 0.96x | 0.82x |
| series_hour/7d | 14.93 | 19.91 | 14.13 | 17.13 | 12.33 | 14.46 | 0.95x | 0.83x |
| series_week/30d | 17.85 | 21.72 | 14.47 | 16.41 | 12.35 | 15.42 | 0.81x | 0.69x |
| series_week/7d | 8.57 | 11.14 | 7.54 | 7.98 | 6.40 | 8.16 | 0.88x | 0.75x |
| top_browsers/30d | 15.12 | 21.68 | 10.54 | 13.44 | 9.69 | 14.02 | 0.70x | 0.64x |
| top_browsers/7d | 6.38 | 7.86 | 5.29 | 7.09 | 4.91 | 5.22 | 0.83x | 0.77x |
| top_cities/30d | 11.23 | 14.63 | 8.62 | 9.16 | 8.95 | 9.51 | 0.77x | 0.80x |
| top_cities/7d | 5.71 | 6.54 | 4.61 | 4.90 | 4.49 | 6.73 | 0.81x | 0.79x |
| top_countries/30d | 11.45 | 14.86 | 8.44 | 9.01 | 8.47 | 9.09 | 0.74x | 0.74x |
| top_countries/7d | 5.84 | 6.54 | 4.88 | 6.10 | 4.69 | 5.67 | 0.84x | 0.80x |
| top_devices/30d | 14.58 | 18.36 | 10.32 | 11.78 | 9.30 | 11.27 | 0.71x | 0.64x |
| top_devices/7d | 6.32 | 7.40 | 5.32 | 6.22 | 5.29 | 6.30 | 0.84x | 0.84x |
| top_os/30d | 11.60 | 13.29 | 9.13 | 10.55 | 8.09 | 9.50 | 0.79x | 0.70x |
| top_os/7d | 5.90 | 6.82 | 5.00 | 6.19 | 5.08 | 5.89 | 0.85x | 0.86x |
| top_pages/30d | 24.15 | 32.95 | 23.34 | 27.74 | 21.97 | 27.19 | 0.97x | 0.91x |
| top_pages/7d | 8.60 | 10.29 | 7.57 | 8.95 | 7.48 | 8.95 | 0.88x | 0.87x |
| top_referrers/30d | 9.55 | 11.45 | 7.19 | 8.51 | 7.31 | 8.07 | 0.75x | 0.77x |
| top_referrers/7d | 4.41 | 5.42 | 3.65 | 4.00 | 3.85 | 4.26 | 0.83x | 0.87x |
| totals/30d | 15.53 | 23.51 | 11.06 | 12.56 | 9.88 | 10.52 | 0.71x | 0.64x |
| totals/7d | 6.05 | 8.42 | 5.36 | 10.09 | 4.39 | 4.91 | 0.89x | 0.73x |
| utm_campaign/30d | 4.36 | 6.10 | 3.61 | 7.58 | 4.22 | 11.31 | 0.83x | 0.97x |
| utm_campaign/7d | 2.86 | 3.43 | 2.17 | 3.09 | 2.95 | 3.66 | 0.76x | 1.03x |
| utm_medium/30d | 4.74 | 7.19 | 3.52 | 4.37 | 4.80 | 6.03 | 0.74x | 1.01x |
| utm_medium/7d | 2.89 | 3.47 | 2.33 | 2.94 | 2.87 | 3.27 | 0.81x | 0.99x |
| utm_source/30d | 4.59 | 6.78 | 3.49 | 9.60 | 4.68 | 5.49 | 0.76x | 1.02x |
| utm_source/7d | 2.81 | 3.48 | 2.21 | 2.51 | 2.60 | 3.07 | 0.79x | 0.92x |

### Per-query p50 / p95 ms, 10m, 1 thread(s)

| query | Go v3 p50 | Go v3 p95 | Rust A p50 | Rust A p95 | Rust B p50 | Rust B p95 | A/Go | B/Go |
|---|---|---|---|---|---|---|---|---|
| compare/30d | 35.30 | 49 | 22.00 | 32.75 | 18.98 | 30.71 | 0.62x | 0.54x |
| compare/7d | 18.01 | 29.71 | 12.99 | 24.00 | 11.03 | 21.78 | 0.72x | 0.61x |
| entry_pages/30d | 53.35 | 62.88 | 34.02 | 46.53 | 30.72 | 41.75 | 0.64x | 0.58x |
| entry_pages/7d | 12.07 | 23.32 | 8.63 | 19.30 | 8.00 | 18.89 | 0.72x | 0.66x |
| events_by_name/30d | 6.62 | 17.70 | 6.20 | 16.07 | 5.67 | 16.23 | 0.94x | 0.86x |
| events_by_name/7d | 3.17 | 14.84 | 2.60 | 3.05 | 2.46 | 10.96 | 0.82x | 0.78x |
| exit_pages/30d | 55.98 | 64.10 | 34.17 | 46.39 | 31.57 | 44.60 | 0.61x | 0.56x |
| exit_pages/7d | 12.95 | 23.70 | 8.38 | 19.36 | 8.07 | 18.71 | 0.65x | 0.62x |
| filter_contains/30d | 105 | 117 | 74.78 | 78.67 | 62.85 | 65.87 | 0.71x | 0.60x |
| filter_contains/7d | 23.74 | 37.59 | 15.84 | 25.52 | 12.99 | 24.12 | 0.67x | 0.55x |
| filter_country_path/30d | 145 | 159 | 88.74 | 92.34 | 80.12 | 82.05 | 0.61x | 0.55x |
| filter_country_path/7d | 31.40 | 42.89 | 18.96 | 31.02 | 18.31 | 27.73 | 0.60x | 0.58x |
| filter_entry/30d | 99.66 | 105 | 87.43 | 92.26 | 70.69 | 73.20 | 0.88x | 0.71x |
| filter_entry/7d | 21.30 | 36.49 | 17.52 | 28.60 | 14.28 | 24.96 | 0.82x | 0.67x |
| funnel_3/30d | 127 | 136 | 119 | 130 | 107 | 121 | 0.93x | 0.84x |
| funnel_3/7d | 28.01 | 40.26 | 25.80 | 37.68 | 22.70 | 33.39 | 0.92x | 0.81x |
| prop_plan/30d | 147 | 163 | 69.07 | 72.89 | 60.20 | 62.82 | 0.47x | 0.41x |
| prop_plan/7d | 36.29 | 47.14 | 13.71 | 25.65 | 12.09 | 22.63 | 0.38x | 0.33x |
| realtime | 2.29 | 2.75 | 1.99 | 2.34 | 1.63 | 2.04 | 0.87x | 0.71x |
| retention/30d | 177 | 188 | 156 | 160 | 144 | 156 | 0.88x | 0.82x |
| retention/7d | 40.34 | 53.29 | 35.05 | 45.23 | 33.06 | 43.76 | 0.87x | 0.82x |
| series_day/30d | 207 | 221 | 202 | 219 | 132 | 147 | 0.97x | 0.64x |
| series_day/7d | 45.82 | 54.72 | 42.73 | 55.66 | 27.79 | 38.29 | 0.93x | 0.61x |
| series_hour/30d | 216 | 228 | 208 | 220 | 166 | 172 | 0.96x | 0.77x |
| series_hour/7d | 49.19 | 65.50 | 44.35 | 55.21 | 34.23 | 49.17 | 0.90x | 0.70x |
| series_week/30d | 44.16 | 56.83 | 38.65 | 50.65 | 29.30 | 40.34 | 0.88x | 0.66x |
| series_week/7d | 13.95 | 25.58 | 11.92 | 22.73 | 9.06 | 19.48 | 0.85x | 0.65x |
| top_browsers/30d | 24.91 | 36.08 | 17.10 | 28.98 | 15.98 | 26.87 | 0.69x | 0.64x |
| top_browsers/7d | 8.14 | 18.01 | 6.33 | 16.67 | 5.62 | 16.18 | 0.78x | 0.69x |
| top_cities/30d | 20.30 | 31.80 | 16.37 | 27.33 | 14.98 | 26.20 | 0.81x | 0.74x |
| top_cities/7d | 7.07 | 18.80 | 5.83 | 15.88 | 5.74 | 15.19 | 0.82x | 0.81x |
| top_countries/30d | 19.29 | 31.45 | 15.06 | 25.87 | 14.14 | 25.05 | 0.78x | 0.73x |
| top_countries/7d | 6.99 | 17.62 | 5.76 | 15.84 | 5.30 | 16.10 | 0.82x | 0.76x |
| top_devices/30d | 23.57 | 33.68 | 15.55 | 26.14 | 14.24 | 24.91 | 0.66x | 0.60x |
| top_devices/7d | 7.47 | 18.34 | 6.09 | 16.85 | 5.37 | 15.73 | 0.81x | 0.72x |
| top_os/30d | 20.79 | 32.87 | 16.05 | 27.20 | 14.40 | 25.32 | 0.77x | 0.69x |
| top_os/7d | 7.41 | 18.46 | 6.42 | 16.89 | 5.49 | 16.04 | 0.87x | 0.74x |
| top_pages/30d | 52.38 | 62.23 | 41.82 | 53.73 | 34.28 | 45.60 | 0.80x | 0.65x |
| top_pages/7d | 12.47 | 24.04 | 10.11 | 21.25 | 10.09 | 20.37 | 0.81x | 0.81x |
| top_referrers/30d | 17.63 | 29.96 | 14.51 | 25.41 | 13.19 | 24.39 | 0.82x | 0.75x |
| top_referrers/7d | 5.51 | 16.35 | 4.47 | 5.21 | 4.48 | 15.10 | 0.81x | 0.81x |
| totals/30d | 23.44 | 40.61 | 14.90 | 30.20 | 12.71 | 24.14 | 0.64x | 0.54x |
| totals/7d | 7.43 | 16.71 | 5.62 | 15.55 | 4.75 | 15.17 | 0.76x | 0.64x |
| utm_campaign/30d | 9.88 | 21.00 | 8.50 | 18.54 | 8.38 | 19.45 | 0.86x | 0.85x |
| utm_campaign/7d | 3.48 | 13.05 | 2.73 | 4.09 | 2.87 | 13.00 | 0.78x | 0.83x |
| utm_medium/30d | 9.33 | 19.87 | 8.40 | 18.40 | 7.99 | 18.84 | 0.90x | 0.86x |
| utm_medium/7d | 3.40 | 4.36 | 2.79 | 3.70 | 2.88 | 13.21 | 0.82x | 0.85x |
| utm_source/30d | 9.66 | 21.07 | 8.89 | 20.31 | 8.54 | 18.90 | 0.92x | 0.88x |
| utm_source/7d | 3.40 | 15.15 | 2.81 | 12.86 | 2.89 | 3.01 | 0.83x | 0.85x |

### Stage B optimizations, each alone on top of A (4 cores)

| variant | 1M 30d sum ms | 1M all 49 ms | 1M warm RSS dash | 10M 30d sum ms | 10M all 49 ms | 10M warm RSS dash | 10M RSS +300 |
|---|---|---|---|---|---|---|---|
| A (baseline) | 73.0 | 95.5 | 84.7 | 442 | 616 | 177 | 266 |
| + bucket cache | 78.3 | 102 | 85.2 | 455 | 614 | 177 | 271 |
| + const-generic kernel | 79.3 | 103 | 83.1 | 451 | 616 | 180 | 271 |
| + AVX2 unpack | 74.8 | 98.7 | 86.2 | 453 | 608 | 182 | 262 |
| + per-width unpack | 78.7 | 104 | 82.6 | 456 | 613 | 183 | 264 |
| + mmap | 89.4 | 112 | 98.9 | 455 | 611 | 298 | 518 |
| + LTO | 82.6 | 108 | 79.4 | 463 | 630 | 178 | 263 |
| B without mmap, no PGO | 68.2 | 90.9 | 85.9 | 414 | 563 | 184 | 272 |
| B without mmap + PGO | 64.3 | 84.1 | 80.8 | 374 | 512 | 184 | 273 |
| B with mmap, no PGO | 65.6 | 85.5 | 97.6 | 399 | 541 | 312 | 529 |
| B with mmap + PGO | 60.6 | 78.5 | 93.6 | 373 | 504 | 314 | 514 |

### Allocators (Rust A, 4 cores)

| allocator | 1M ingest ev/s | 1M ingest peak MiB | 10M ingest ev/s | 10M ingest peak MiB | 1M 30d ms | 1M RSS dash | 10M 30d ms | 10M RSS dash | 10M RSS +300 |
|---|---|---|---|---|---|---|---|---|---|
| mimalloc (A default) | 142,456 | 308 | 158,938 | 380 | 73.0 | 84.7 | 442 | 177 | 266 |
| mimalloc, purge_delay=0, no eager commit | 149,285 | 177 | 169,897 | 228 | 81.1 | 57.4 | 511 | 135 | 206 |
| jemalloc | 151,638 | 298 | 182,958 | 340 | 89.5 | 53.2 | 477 | 108 | 161 |
| musl malloc | 124,891 | 129 | 141,351 | 178 | 117 | 18.2 | 550 | 53.9 | 118 |
| glibc malloc (dynamic, reference) | 141,168 | 238 | 164,669 | 565 | 63.1 | 27.1 | 438 | 88.0 | 141 |

### zstd decoding of every part section (1 core)

| decoder | size | parts | file MiB | raw MiB | ms | raw MiB/s |
|---|---|---|---|---|---|---|
| libzstd (C, zstd crate) | 1m | 171 | 31.2 | 37.2 | 20.3 | 1,830 |
| ruzstd (pure Rust) | 1m | 171 | 31.2 | 37.2 | 60.3 | 617 |
| libzstd (C, zstd crate) | 10m | 171 | 272 | 290 | 114 | 2,544 |
| ruzstd (pure Rust) | 10m | 171 | 272 | 290 | 203 | 1,427 |

### High cardinality (10M rows, 1M distinct paths, 4 cores)

| step | Go v3 | Rust A | Rust B |
|---|---|---|---|
| ingest total_s | 66.7 | 70.3 | 67.2 |
| ingest time_peak_mib | 580 | 466 | 435 |
| rebuild wall_s | 22.0 | 19.7 | 29.5 |
| rebuild peak_mib | 530 | 484 | 329 |
| top10_pv_30d | 1.67 s, 666 MiB, 10 lines, md5 20195201 | 1.22 s, 545 MiB, 10 lines, md5 20195201 | 1.35 s, 518 MiB, 10 lines, md5 20195201 |
| top10_visitors_30d | 1.96 s, 644 MiB, 10 lines, md5 20195201 | 1.69 s, 536 MiB, 10 lines, md5 20195201 | 1.76 s, 515 MiB, 10 lines, md5 20195201 |
| top10_pv_all | 2.16 s, 825 MiB, 10 lines, md5 d188255f | 1.65 s, 682 MiB, 10 lines, md5 d188255f | 1.94 s, 666 MiB, 10 lines, md5 d188255f |
| top10_visitors_all | 2.96 s, 893 MiB, 10 lines, md5 d188255f | 2.56 s, 666 MiB, 10 lines, md5 d188255f | 2.77 s, 660 MiB, 10 lines, md5 d188255f |
| nolimit_all | 5.88 s, 1,081 MiB, 998800 lines, md5 3a39cd04 | 5.90 s, 939 MiB, 998800 lines, md5 3a39cd04 | 5.96 s, 902 MiB, 998800 lines, md5 3a39cd04 |
