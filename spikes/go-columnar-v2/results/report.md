
### results/1m

Cross-engine exact comparison: 351 result sets, 0 differ.

| metric | own | DuckDB |
|---|---|---|
| events | 1120465 | 1120465 |
| ingest to ack (1000/commit), s | 9.3 | 23.9 |
| k events/s to ack | 121 | 47 |
| derive sessions / final compaction, s | 0.8 | 2.0 (+1.4 checkpoint) |
| total ingest to queryable, s | 10.0 | 27.6 |
| peak RSS ingest, MiB | 677 | 1442 |
| on disk, MiB | 81 (log 58, parts 23) | 135 |
| cold open, ms | 248 | 63 |
| cold first query, ms | 164 | 92 |
| warm open, ms | 209 | 51 |
| RSS after open, MiB | 51 | 67 |
| RSS warm after all queries, MiB | 191 | 217 |
| all queries once from cold, ms | 536 | 2105 |
| flush 1000 events, p50/p95 ms | 2.9 / 5.8 | 12.2 / 24.2 |
| same + 600 session UPDATEs, p50/p95 ms | no updates exist | 1222 / 1358 |
| first query after a flush, top pages of newest day, p50/p95 ms | 6.6 / 12.7 | needs re-materialize |
| newest-day compaction p50/p95, ms | 43 / 57 | - |
| sessions on the fly for one site (window functions), ms | - | 170 |
| 2000 small batches (100k events, 16 clients): ingest / compact, s | 0.6 / 0.09 | - |
| rebuild from log, s (peak RSS MiB) | 3.9 (545) | n/a; re-materialize above |
| retention drop / delete site, ms | 13 / 12 | 12 / 21 |
| physical erase, ms | 2694 (log GC) | 2553 (re-materialize + checkpoint) |

| query | own p50 / p95 ms | DuckDB p50 / p95 ms |
|---|---|---|
| compare/30d | 11.8 / 16.4 | 74.2 / 93.5 |
| entry_pages/30d | 18.5 / 26.0 | 74.0 / 101.2 |
| events_by_name/30d | 1.6 / 2.0 | 16.9 / 26.2 |
| exit_pages/30d | 18.2 / 28.4 | 78.3 / 100.1 |
| filter_contains/30d | 2.7 / 5.3 | 22.0 / 32.6 |
| filter_country_path/30d | 2.5 / 3.5 | 25.8 / 34.8 |
| filter_entry/30d | 9.8 / 12.0 | 47.0 / 59.3 |
| funnel_3/30d | 2.7 / 3.1 | 128.5 / 157.6 |
| prop_plan/30d | 14.1 / 20.9 | 17.7 / 28.3 |
| retention/30d | 7.3 / 11.5 | 42.8 / 60.0 |
| series_day/30d | 4.2 / 6.5 | 122.2 / 150.6 |
| series_hour/30d | 5.5 / 9.2 | 102.8 / 148.4 |
| series_week/30d | 5.4 / 9.1 | 123.6 / 145.1 |
| top_browsers/30d | 7.6 / 12.9 | 56.2 / 65.6 |
| top_cities/30d | 10.0 / 14.5 | 51.0 / 60.7 |
| top_countries/30d | 7.8 / 16.9 | 47.1 / 57.0 |
| top_devices/30d | 7.8 / 15.0 | 45.9 / 56.0 |
| top_os/30d | 6.3 / 7.8 | 50.9 / 60.5 |
| top_pages/30d | 34.3 / 44.9 | 110.5 / 144.6 |
| top_referrers/30d | 7.9 / 9.8 | 41.2 / 53.0 |
| totals/30d | 7.6 / 12.2 | 41.8 / 59.3 |
| utm_campaign/30d | 3.0 / 5.0 | 20.6 / 32.9 |
| utm_medium/30d | 2.3 / 4.7 | 20.7 / 32.4 |
| utm_source/30d | 2.8 / 5.4 | 21.5 / 31.8 |
| compare/7d | 3.4 / 5.5 | 52.8 / 62.0 |
| entry_pages/7d | 5.8 / 10.1 | 40.0 / 53.1 |
| events_by_name/7d | 0.8 / 1.3 | 15.1 / 24.3 |
| exit_pages/7d | 5.8 / 10.3 | 44.0 / 56.7 |
| filter_contains/7d | 1.3 / 3.1 | 22.4 / 33.8 |
| filter_country_path/7d | 1.2 / 1.7 | 23.8 / 33.1 |
| filter_entry/7d | 3.1 / 5.1 | 34.4 / 49.3 |
| funnel_3/7d | 0.7 / 1.3 | 44.1 / 53.9 |
| prop_plan/7d | 4.3 / 7.8 | 17.2 / 27.3 |
| retention/7d | 2.3 / 3.1 | 19.1 / 28.8 |
| series_day/7d | 1.3 / 3.0 | 43.4 / 50.1 |
| series_hour/7d | 1.9 / 3.4 | 41.6 / 50.4 |
| series_week/7d | 1.8 / 3.1 | 43.2 / 69.1 |
| top_browsers/7d | 1.6 / 2.9 | 23.1 / 36.5 |
| top_cities/7d | 2.1 / 4.6 | 28.8 / 37.2 |
| top_countries/7d | 2.2 / 4.3 | 24.3 / 34.3 |
| top_devices/7d | 1.6 / 4.6 | 21.8 / 31.4 |
| top_os/7d | 1.3 / 2.7 | 23.2 / 34.6 |
| top_pages/7d | 7.3 / 12.3 | 43.7 / 54.6 |
| top_referrers/7d | 2.2 / 5.1 | 23.1 / 32.0 |
| totals/7d | 2.2 / 3.2 | 24.2 / 38.5 |
| utm_campaign/7d | 0.8 / 1.6 | 17.4 / 26.6 |
| utm_medium/7d | 1.0 / 1.6 | 20.6 / 32.2 |
| utm_source/7d | 0.7 / 1.4 | 17.3 / 27.8 |
| realtime | 0.0 / 0.0 | 11.8 / 20.6 |
| **sum of p50, 7d** | **57** | **709** |
| **sum of p50, 30d** | **202** | **1383** |

### results/10m

Cross-engine exact comparison: 351 result sets, 0 differ.

| metric | own | DuckDB |
|---|---|---|
| events | 11200870 | 11200870 |
| ingest to ack (1000/commit), s | 102.4 | 254.1 |
| k events/s to ack | 109 | 44 |
| derive sessions / final compaction, s | 1.5 | 25.5 (+0.1 checkpoint) |
| total ingest to queryable, s | 104.0 | 281.3 |
| peak RSS ingest, MiB | 1415 | 7550 |
| on disk, MiB | 656 (log 433, parts 223) | 977 |
| cold open, ms | 191 | 58 |
| cold first query, ms | 1024 | 644 |
| warm open, ms | 77 | 48 |
| RSS after open, MiB | 26 | 73 |
| RSS warm after all queries, MiB | 1602 | 601 |
| all queries once from cold, ms | 2915 | 12595 |
| flush 1000 events, p50/p95 ms | 3.4 / 10.7 | 12.2 / 19.7 |
| same + 600 session UPDATEs, p50/p95 ms | no updates exist | 3712 / 3997 |
| first query after a flush, top pages of newest day, p50/p95 ms | 24.8 / 41.6 | needs re-materialize |
| newest-day compaction p50/p95, ms | 136 / 140 | - |
| sessions on the fly for one site (window functions), ms | - | 1288 |
| 2000 small batches (100k events, 16 clients): ingest / compact, s | 0.6 / 0.07 | - |
| rebuild from log, s (peak RSS MiB) | 26.3 (4233) | n/a; re-materialize above |
| retention drop / delete site, ms | 9 / 14 | 25 / 133 |
| physical erase, ms | 26720 (log GC) | 19007 (re-materialize + checkpoint) |

| query | own p50 / p95 ms | DuckDB p50 / p95 ms |
|---|---|---|
| compare/30d | 111.4 / 164.5 | 407.2 / 447.2 |
| entry_pages/30d | 95.9 / 117.2 | 407.7 / 441.6 |
| events_by_name/30d | 13.8 / 23.4 | 46.4 / 56.7 |
| exit_pages/30d | 89.5 / 98.9 | 423.3 / 512.7 |
| filter_contains/30d | 21.0 / 28.0 | 88.4 / 100.8 |
| filter_country_path/30d | 17.2 / 24.0 | 100.8 / 111.4 |
| filter_entry/30d | 41.1 / 51.2 | 218.9 / 233.1 |
| funnel_3/30d | 27.5 / 40.5 | 979.4 / 1067.7 |
| prop_plan/30d | 107.5 / 118.3 | 57.1 / 66.2 |
| retention/30d | 78.8 / 87.4 | 211.4 / 239.1 |
| series_day/30d | 35.3 / 47.3 | 714.5 / 762.6 |
| series_hour/30d | 43.1 / 57.9 | 727.8 / 843.7 |
| series_week/30d | 44.4 / 68.5 | 732.0 / 825.3 |
| top_browsers/30d | 54.1 / 65.0 | 339.3 / 397.1 |
| top_cities/30d | 53.8 / 76.5 | 310.8 / 332.6 |
| top_countries/30d | 49.1 / 64.6 | 275.3 / 314.7 |
| top_devices/30d | 54.2 / 70.4 | 297.1 / 338.8 |
| top_os/30d | 50.1 / 70.9 | 290.1 / 299.0 |
| top_pages/30d | 166.1 / 221.3 | 778.2 / 896.2 |
| top_referrers/30d | 52.3 / 68.3 | 241.5 / 269.5 |
| totals/30d | 68.6 / 86.7 | 250.4 / 284.9 |
| utm_campaign/30d | 18.5 / 29.0 | 79.9 / 87.3 |
| utm_medium/30d | 16.6 / 25.2 | 81.3 / 95.2 |
| utm_source/30d | 19.6 / 26.6 | 78.6 / 87.4 |
| compare/7d | 25.2 / 44.2 | 234.6 / 282.3 |
| entry_pages/7d | 17.5 / 23.1 | 168.7 / 210.0 |
| events_by_name/7d | 3.9 / 4.6 | 44.4 / 55.6 |
| exit_pages/7d | 16.8 / 23.4 | 157.3 / 172.8 |
| filter_contains/7d | 5.8 / 10.4 | 70.7 / 80.0 |
| filter_country_path/7d | 4.8 / 7.0 | 77.5 / 88.2 |
| filter_entry/7d | 10.3 / 13.8 | 123.5 / 147.8 |
| funnel_3/7d | 5.4 / 6.2 | 278.9 / 327.6 |
| prop_plan/7d | 25.6 / 30.8 | 55.9 / 66.2 |
| retention/7d | 19.3 / 24.6 | 78.5 / 86.8 |
| series_day/7d | 11.4 / 16.3 | 219.6 / 232.1 |
| series_hour/7d | 9.8 / 12.4 | 220.7 / 239.5 |
| series_week/7d | 13.6 / 15.6 | 233.8 / 250.1 |
| top_browsers/7d | 11.3 / 13.3 | 137.2 / 157.8 |
| top_cities/7d | 13.9 / 18.3 | 127.1 / 141.1 |
| top_countries/7d | 10.5 / 11.8 | 121.9 / 137.3 |
| top_devices/7d | 10.4 / 12.1 | 123.6 / 166.3 |
| top_os/7d | 9.9 / 10.9 | 134.0 / 152.5 |
| top_pages/7d | 27.7 / 39.5 | 251.1 / 268.4 |
| top_referrers/7d | 9.7 / 12.1 | 97.5 / 108.5 |
| totals/7d | 14.2 / 20.5 | 109.8 / 119.8 |
| utm_campaign/7d | 4.4 / 5.5 | 72.5 / 82.2 |
| utm_medium/7d | 4.7 / 6.3 | 72.0 / 97.5 |
| utm_source/7d | 4.6 / 7.3 | 69.4 / 78.8 |
| realtime | 0.1 / 0.3 | 22.3 / 34.4 |
| **sum of p50, 7d** | **291** | **3280** |
| **sum of p50, 30d** | **1329** | **8137** |
