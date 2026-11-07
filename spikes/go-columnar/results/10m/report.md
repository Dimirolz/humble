| engine | rows | ingest s | k rows/s | disk MiB | RSS after ingest MiB | peak RSS ingest MiB | open ms | first query ms | cold, all queries ms | RSS after open MiB | RSS warm MiB | Go heap warm MiB | 1s-flush append p50/p95 ms | 1s-flush with session updates p50/p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 10000101 | 32.02 | 312 | 307.7 | 349 | 1336 | 83.5 | 71.59 | 1411.6 | 6 | 248 | 238 | 269.0 / 1866.3 | 272.0 / 292.2 |
| duck-arrival-idx-t1 | - | - | - | - | - | - | 35.8 | 351.39 | 4573.4 | 56 | 999 | 0 | - / - | - / - |
| duck-arrival-idx | 10000101 | 116.96 | 86 | 1314.0 | 1179 | 1907 | 37.8 | 165.20 | 2090.7 | 57 | 932 | 0 | 30.9 / 87.4 | 3296.5 / 4315.9 |
| duck-sorted-t1 | - | - | - | - | - | - | 89.2 | 264.60 | 4094.1 | 50 | 620 | 0 | - / - | - / - |
| duck-sorted | 10000101 | 162.53 | 62 | 682.3 | 929 | 1513 | 79.6 | 75.14 | 2511.4 | 57 | 704 | 0 | 24.5 / 35.4 | 3267.1 / 3552.7 |

Warm latency, p50 / p95 in ms.

| query | naive | duck-arrival-idx-t1 | duck-arrival-idx | duck-sorted-t1 | duck-sorted |
|---|---|---|---|---|---|
| total_pageviews/7d | 0.90 / 1.25 | 29.46 / 39.59 | 10.02 / 13.84 | 6.92 / 18.23 | 4.65 / 15.71 |
| unique_visitors/7d | 5.44 / 15.62 | 36.13 / 45.15 | 12.85 / 21.70 | 15.03 / 26.45 | 12.40 / 26.69 |
| unique_visitors_exact/7d | 5.31 / 15.14 | 81.62 / 90.13 | 29.19 / 39.49 | 55.72 / 71.67 | 52.05 / 72.58 |
| sessions/7d | 2.90 / 4.01 | 10.51 / 19.44 | 4.82 / 14.78 | 3.81 / 4.74 | 4.28 / 20.18 |
| bounce_rate/7d | 2.06 / 2.96 | 12.47 / 22.69 | 6.25 / 14.98 | 5.78 / 15.24 | 6.57 / 16.78 |
| avg_duration/7d | 2.02 / 3.05 | 11.76 / 22.15 | 6.72 / 13.66 | 5.33 / 15.60 | 2.94 / 8.36 |
| views_per_visit/7d | 1.97 / 2.61 | 11.65 / 21.51 | 6.79 / 12.61 | 4.82 / 17.05 | 3.05 / 21.25 |
| top_pages/7d | 1.66 / 2.83 | 39.80 / 51.64 | 15.65 / 25.91 | 18.10 / 28.78 | 15.71 / 38.51 |
| top_referrers/7d | 2.60 / 3.18 | 37.51 / 47.47 | 14.16 / 17.50 | 16.92 / 28.13 | 15.61 / 32.38 |
| top_countries/7d | 0.36 / 0.59 | 15.54 / 27.30 | 7.67 / 17.74 | 8.92 / 20.63 | 8.24 / 21.66 |
| browsers/7d | 0.71 / 0.85 | 15.63 / 26.11 | 8.09 / 17.35 | 9.29 / 21.21 | 9.02 / 20.89 |
| devices/7d | 0.70 / 1.08 | 16.90 / 27.59 | 7.42 / 17.48 | 11.99 / 24.00 | 6.67 / 18.62 |
| pageviews_per_day/7d | 9.45 / 20.14 | 54.34 / 58.81 | 16.79 / 23.77 | 28.09 / 42.77 | 23.71 / 38.67 |
| pageviews_per_hour/7d | 10.21 / 19.99 | 54.95 / 58.36 | 18.37 / 28.07 | 27.66 / 39.28 | 30.11 / 54.87 |
| visitors_per_day/7d | 5.67 / 10.80 | 64.74 / 73.68 | 19.76 / 27.23 | 33.40 / 44.80 | 32.70 / 62.72 |
| bounce_per_day/7d | 2.70 / 3.17 | 22.46 / 32.77 | 11.77 / 21.01 | 13.15 / 23.91 | 20.33 / 33.34 |
| filtered_country_path/7d | 6.53 / 13.50 | 25.70 / 38.23 | 11.58 / 16.25 | 13.69 / 24.36 | 11.90 / 32.91 |
| utm_campaigns_join/7d | 33.73 / 65.09 | 650.56 / 838.13 | 177.56 / 711.36 | 467.76 / 564.37 | 392.70 / 503.23 |
| total_pageviews/30d | 4.45 / 12.01 | 101.20 / 121.04 | 28.76 / 43.64 | 14.96 / 40.17 | 18.84 / 31.91 |
| unique_visitors/30d | 23.16 / 36.00 | 158.21 / 196.77 | 44.34 / 55.20 | 61.16 / 64.02 | 47.04 / 65.35 |
| unique_visitors_exact/30d | 22.86 / 34.38 | 506.18 / 579.36 | 111.89 / 126.65 | 396.79 / 545.73 | 169.55 / 188.08 |
| sessions/30d | 8.69 / 18.17 | 29.95 / 41.53 | 10.48 / 21.85 | 3.02 / 5.25 | 3.31 / 20.09 |
| bounce_rate/30d | 10.27 / 18.54 | 40.12 / 58.15 | 14.69 / 24.92 | 9.89 / 20.49 | 11.71 / 36.25 |
| avg_duration/30d | 8.89 / 17.77 | 36.22 / 46.74 | 14.64 / 21.41 | 6.91 / 16.57 | 9.68 / 19.86 |
| views_per_visit/30d | 8.68 / 18.82 | 34.83 / 46.28 | 12.51 / 22.76 | 6.68 / 17.79 | 6.84 / 26.29 |
| top_pages/30d | 5.76 / 14.82 | 170.97 / 187.75 | 54.69 / 68.47 | 66.14 / 84.02 | 46.17 / 62.42 |
| top_referrers/30d | 10.70 / 21.20 | 162.24 / 170.63 | 52.26 / 58.37 | 63.00 / 68.37 | 44.96 / 59.61 |
| top_countries/30d | 1.82 / 2.86 | 57.68 / 61.53 | 19.42 / 24.48 | 17.82 / 28.54 | 18.13 / 32.80 |
| browsers/30d | 3.18 / 3.83 | 59.15 / 71.31 | 18.87 / 25.42 | 18.77 / 30.35 | 21.31 / 40.57 |
| devices/30d | 3.24 / 3.61 | 60.41 / 66.40 | 19.40 / 23.72 | 19.40 / 29.68 | 20.95 / 35.99 |
| pageviews_per_day/30d | 40.57 / 51.31 | 205.26 / 218.52 | 69.34 / 78.50 | 110.61 / 135.18 | 83.81 / 96.40 |
| pageviews_per_hour/30d | 53.61 / 56.90 | 207.56 / 225.88 | 67.88 / 77.95 | 117.78 / 129.77 | 90.68 / 97.37 |
| visitors_per_day/30d | 24.01 / 33.68 | 268.32 / 295.50 | 69.47 / 80.81 | 142.10 / 161.05 | 105.73 / 119.97 |
| bounce_per_day/30d | 12.25 / 22.71 | 98.47 / 115.25 | 27.24 / 38.21 | 55.50 / 59.67 | 41.93 / 64.62 |
| filtered_country_path/30d | 27.01 / 38.50 | 98.75 / 137.21 | 26.11 / 35.25 | 52.50 / 62.87 | 45.38 / 59.00 |
| utm_campaigns_join/30d | 90.15 / 96.95 | 1284.84 / 1467.30 | 352.31 / 394.32 | 986.88 / 1444.62 | 728.61 / 896.88 |
| **sum of p50s, 7d** | **94.9** | **1191.7** | **385.5** | **746.4** | **652.6** |
| **sum of p50s, 30d** | **359.3** | **3580.4** | **1014.3** | **2149.9** | **1514.6** |

Cross-engine result check against naive (`exact` = same keys and values within rounding; approximations are DuckDB's approx_count_distinct).
- duck-arrival-idx-t1: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 6.7%
  - filtered_country_path/30d: 0.7%
  - filtered_country_path/7d: 1.8%
  - unique_visitors/30d: 1.7%
  - unique_visitors/7d: 2.1%
  - utm_campaigns_join/30d: 6.4%
  - utm_campaigns_join/7d: 3.3%
  - visitors_per_day/30d: 6.7%
  - visitors_per_day/7d: 6.7%
- duck-arrival-idx: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 6.7%
  - filtered_country_path/30d: 0.7%
  - filtered_country_path/7d: 1.8%
  - unique_visitors/30d: 1.7%
  - unique_visitors/7d: 2.1%
  - utm_campaigns_join/30d: 6.4%
  - utm_campaigns_join/7d: 3.3%
  - visitors_per_day/30d: 6.7%
  - visitors_per_day/7d: 6.7%
- duck-sorted-t1: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 6.7%
  - filtered_country_path/30d: 0.7%
  - filtered_country_path/7d: 1.8%
  - unique_visitors/30d: 1.7%
  - unique_visitors/7d: 2.1%
  - utm_campaigns_join/30d: 6.4%
  - utm_campaigns_join/7d: 3.3%
  - visitors_per_day/30d: 6.7%
  - visitors_per_day/7d: 6.7%
- duck-sorted: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 6.7%
  - filtered_country_path/30d: 0.7%
  - filtered_country_path/7d: 1.8%
  - unique_visitors/30d: 1.7%
  - unique_visitors/7d: 2.1%
  - utm_campaigns_join/30d: 6.4%
  - utm_campaigns_join/7d: 3.3%
  - visitors_per_day/30d: 6.7%
  - visitors_per_day/7d: 6.7%
