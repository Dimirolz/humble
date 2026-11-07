| engine | rows | ingest s | k rows/s | disk MiB | RSS after ingest MiB | peak RSS ingest MiB | open ms | first query ms | cold, all queries ms | RSS after open MiB | RSS warm MiB | Go heap warm MiB | 1s-flush append p50/p95 ms | 1s-flush with session updates p50/p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 1000135 | 4.73 | 212 | 30.8 | 40 | 123 | 74.9 | 15.68 | 173.7 | 6 | 38 | 26 | 65.5 / 115.2 | 95.8 / 114.7 |
| duck-arrival-idx-t1 | - | - | - | - | - | - | 61.1 | 33.34 | 469.2 | 56 | 237 | 0 | - / - | - / - |
| duck-arrival-idx | 1000135 | 19.58 | 51 | 135.5 | 416 | 564 | 56.0 | 21.98 | 296.7 | 59 | 198 | 0 | 29.2 / 42.3 | 1019.3 / 1217.7 |
| duck-sorted-t1 | - | - | - | - | - | - | 44.9 | 39.09 | 289.8 | 58 | 168 | 0 | - / - | - / - |
| duck-sorted | 1000135 | 21.43 | 47 | 82.8 | 232 | 374 | 40.7 | 24.87 | 287.1 | 58 | 193 | 0 | 32.8 / 51.2 | 1150.0 / 1394.2 |
| duck18-arrival-idx-t1 | - | - | - | - | - | - | 8.5 | 41.16 | 878.1 | 27 | 160 | 0 | - / - | - / - |
| duck18-arrival-idx | 1000135 | 25.57 | 39 | 124.5 | 164 | 298 | 9.8 | 16.31 | 419.0 | 25 | 207 | 0 | 25.2 / 33.0 | 898.0 / 1180.4 |

Warm latency, p50 / p95 in ms.

| query | naive | duck-arrival-idx-t1 | duck-arrival-idx | duck-sorted-t1 | duck-sorted | duck18-arrival-idx-t1 | duck18-arrival-idx |
|---|---|---|---|---|---|---|---|
| total_pageviews/7d | 0.09 / 0.12 | 3.85 / 6.06 | 3.54 / 5.91 | 1.94 / 2.43 | 2.33 / 3.67 | 3.91 / 13.08 | 2.34 / 3.86 |
| unique_visitors/7d | 0.56 / 0.67 | 5.14 / 15.99 | 4.23 / 13.29 | 3.16 / 4.78 | 3.58 / 8.12 | 9.33 / 19.90 | 4.89 / 11.93 |
| unique_visitors_exact/7d | 0.54 / 0.64 | 7.42 / 18.18 | 6.19 / 14.96 | 5.07 / 15.36 | 7.04 / 15.93 | 7.79 / 18.63 | 5.28 / 8.88 |
| sessions/7d | 0.20 / 0.32 | 2.16 / 3.03 | 2.52 / 4.03 | 1.58 / 2.32 | 2.17 / 7.74 | 1.84 / 2.32 | 1.91 / 3.94 |
| bounce_rate/7d | 0.20 / 0.26 | 2.79 / 4.14 | 3.19 / 4.82 | 2.07 / 2.69 | 2.78 / 8.80 | 2.42 / 6.79 | 2.18 / 2.90 |
| avg_duration/7d | 0.20 / 0.32 | 2.79 / 3.76 | 3.23 / 4.06 | 1.92 / 2.19 | 2.31 / 6.09 | 3.04 / 5.83 | 2.17 / 3.13 |
| views_per_visit/7d | 0.09 / 0.13 | 2.65 / 3.68 | 3.16 / 3.94 | 2.13 / 3.34 | 2.13 / 3.56 | 2.87 / 3.88 | 2.09 / 2.63 |
| top_pages/7d | 0.67 / 0.95 | 7.00 / 17.31 | 6.02 / 14.48 | 5.13 / 15.66 | 5.24 / 13.71 | 16.34 / 32.27 | 8.60 / 18.63 |
| top_referrers/7d | 0.29 / 0.38 | 6.54 / 16.82 | 5.12 / 14.50 | 4.53 / 14.18 | 4.29 / 8.10 | 11.89 / 22.00 | 7.85 / 16.43 |
| top_countries/7d | 0.06 / 0.10 | 4.35 / 14.65 | 3.92 / 13.12 | 3.41 / 4.94 | 3.33 / 5.10 | 4.58 / 9.52 | 4.09 / 12.67 |
| browsers/7d | 0.08 / 0.12 | 4.54 / 13.84 | 3.97 / 10.14 | 3.54 / 5.06 | 3.21 / 4.11 | 4.38 / 14.16 | 4.28 / 11.90 |
| devices/7d | 0.08 / 0.11 | 4.57 / 14.36 | 4.32 / 14.21 | 3.37 / 5.45 | 3.15 / 9.62 | 4.64 / 11.29 | 4.03 / 5.86 |
| pageviews_per_day/7d | 0.99 / 1.09 | 7.05 / 17.60 | 5.93 / 13.69 | 4.82 / 13.35 | 4.99 / 14.53 | 5.82 / 16.83 | 3.57 / 5.42 |
| pageviews_per_hour/7d | 1.15 / 1.41 | 7.33 / 17.00 | 5.52 / 14.13 | 5.17 / 14.61 | 4.80 / 10.48 | 10.35 / 22.98 | 7.08 / 15.47 |
| visitors_per_day/7d | 0.54 / 0.68 | 7.64 / 18.23 | 6.41 / 15.93 | 5.94 / 15.65 | 5.38 / 13.95 | 10.23 / 21.17 | 6.37 / 17.45 |
| bounce_per_day/7d | 0.30 / 0.37 | 4.05 / 9.04 | 4.26 / 5.76 | 3.96 / 13.59 | 3.31 / 7.59 | 3.33 / 5.02 | 2.52 / 3.07 |
| filtered_country_path/7d | 0.66 / 0.86 | 4.60 / 14.33 | 4.15 / 6.79 | 3.34 / 9.36 | 3.07 / 3.97 | 4.66 / 12.17 | 2.97 / 5.01 |
| utm_campaigns_join/7d | 2.86 / 5.88 | 40.21 / 55.04 | 32.82 / 50.79 | 37.91 / 52.48 | 32.23 / 47.05 | 62.43 / 70.53 | 43.42 / 67.94 |
| total_pageviews/30d | 0.39 / 0.51 | 10.89 / 21.74 | 5.55 / 14.17 | 3.25 / 4.59 | 2.69 / 4.15 | 10.86 / 21.38 | 5.18 / 13.76 |
| unique_visitors/30d | 2.30 / 2.81 | 17.36 / 30.19 | 8.48 / 18.54 | 7.08 / 17.02 | 4.59 / 12.71 | 36.55 / 47.63 | 14.79 / 22.01 |
| unique_visitors_exact/30d | 2.21 / 2.70 | 28.59 / 43.40 | 17.23 / 26.69 | 15.94 / 27.18 | 10.50 / 20.60 | 32.98 / 56.54 | 18.68 / 25.02 |
| sessions/30d | 0.88 / 1.27 | 4.54 / 14.49 | 3.83 / 7.62 | 1.46 / 2.02 | 1.48 / 2.15 | 4.26 / 7.87 | 2.01 / 5.96 |
| bounce_rate/30d | 0.90 / 1.22 | 6.20 / 16.58 | 4.42 / 12.88 | 2.73 / 4.44 | 2.39 / 7.81 | 5.48 / 13.48 | 2.50 / 5.74 |
| avg_duration/30d | 1.25 / 1.34 | 5.64 / 15.50 | 4.10 / 10.64 | 1.97 / 2.25 | 1.90 / 2.37 | 5.66 / 15.13 | 2.70 / 6.30 |
| views_per_visit/30d | 1.23 / 1.58 | 5.40 / 15.22 | 4.01 / 12.72 | 1.98 / 2.86 | 1.87 / 2.18 | 5.24 / 14.68 | 3.31 / 7.96 |
| top_pages/30d | 0.94 / 1.28 | 19.95 / 32.12 | 13.07 / 23.64 | 8.66 / 19.41 | 6.30 / 16.31 | 47.99 / 67.52 | 19.03 / 30.47 |
| top_referrers/30d | 1.09 / 1.31 | 20.57 / 32.29 | 11.79 / 21.16 | 8.94 / 18.88 | 5.38 / 14.51 | 42.49 / 57.19 | 16.51 / 30.15 |
| top_countries/30d | 0.16 / 0.25 | 7.78 / 18.44 | 6.38 / 16.48 | 5.09 / 14.73 | 3.54 / 6.49 | 9.83 / 20.81 | 5.42 / 16.14 |
| browsers/30d | 0.32 / 0.42 | 7.71 / 17.49 | 5.44 / 14.62 | 4.58 / 13.43 | 3.43 / 5.87 | 11.51 / 23.57 | 5.94 / 15.92 |
| devices/30d | 0.31 / 0.36 | 7.92 / 17.86 | 5.29 / 15.16 | 5.42 / 15.82 | 3.40 / 9.58 | 13.96 / 24.48 | 5.66 / 15.19 |
| pageviews_per_day/30d | 4.05 / 13.74 | 22.16 / 33.88 | 9.35 / 16.33 | 14.30 / 25.89 | 6.91 / 16.32 | 22.18 / 34.45 | 8.39 / 15.56 |
| pageviews_per_hour/30d | 4.61 / 14.26 | 25.69 / 42.77 | 9.59 / 19.50 | 16.29 / 25.70 | 8.16 / 16.31 | 45.40 / 59.63 | 15.98 / 28.79 |
| visitors_per_day/30d | 2.26 / 4.98 | 26.15 / 40.58 | 10.40 / 19.24 | 16.92 / 28.34 | 8.38 / 18.71 | 39.55 / 50.03 | 21.98 / 42.24 |
| bounce_per_day/30d | 0.90 / 1.24 | 14.11 / 25.11 | 5.75 / 15.23 | 7.47 / 18.57 | 5.25 / 11.82 | 11.32 / 19.09 | 5.05 / 13.88 |
| filtered_country_path/30d | 2.71 / 4.63 | 13.02 / 23.50 | 5.67 / 14.78 | 7.63 / 18.16 | 4.73 / 16.53 | 15.99 / 26.23 | 9.79 / 22.40 |
| utm_campaigns_join/30d | 8.44 / 16.82 | 99.02 / 141.94 | 43.92 / 57.89 | 86.03 / 105.26 | 46.30 / 60.61 | 252.07 / 281.41 | 156.99 / 227.12 |
| **sum of p50s, 7d** | **9.6** | **124.7** | **108.5** | **99.0** | **95.3** | **169.8** | **115.7** |
| **sum of p50s, 30d** | **35.0** | **342.7** | **174.3** | **215.7** | **127.2** | **613.3** | **319.9** |

Cross-engine result check against naive (`exact` = same keys and values within rounding; approximations are DuckDB's approx_count_distinct).
- duck-arrival-idx-t1: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 11.7%
  - filtered_country_path/30d: 1.7%
  - filtered_country_path/7d: 4.2%
  - unique_visitors/30d: 2.5%
  - unique_visitors/7d: 5.1%
  - utm_campaigns_join/30d: 11.7%
  - utm_campaigns_join/7d: 5.3%
  - visitors_per_day/30d: 5.9%
  - visitors_per_day/7d: 5.9%
- duck-arrival-idx: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 11.7%
  - filtered_country_path/30d: 1.7%
  - filtered_country_path/7d: 4.2%
  - unique_visitors/30d: 2.5%
  - unique_visitors/7d: 5.1%
  - utm_campaigns_join/30d: 11.7%
  - utm_campaigns_join/7d: 5.3%
  - visitors_per_day/30d: 5.9%
  - visitors_per_day/7d: 5.9%
- duck-sorted-t1: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 11.7%
  - filtered_country_path/30d: 1.7%
  - filtered_country_path/7d: 4.2%
  - unique_visitors/30d: 2.5%
  - unique_visitors/7d: 5.1%
  - utm_campaigns_join/30d: 11.7%
  - utm_campaigns_join/7d: 5.3%
  - visitors_per_day/30d: 5.9%
  - visitors_per_day/7d: 5.9%
- duck-sorted: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 11.7%
  - filtered_country_path/30d: 1.7%
  - filtered_country_path/7d: 4.2%
  - unique_visitors/30d: 2.5%
  - unique_visitors/7d: 5.1%
  - utm_campaigns_join/30d: 11.7%
  - utm_campaigns_join/7d: 5.3%
  - visitors_per_day/30d: 5.9%
  - visitors_per_day/7d: 5.9%
- duck18-arrival-idx-t1: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 37.0%
  - filtered_country_path/30d: 2.9%
  - filtered_country_path/7d: 16.8%
  - unique_visitors/30d: 12.8%
  - unique_visitors/7d: 3.9%
  - utm_campaigns_join/30d: 37.0%
  - utm_campaigns_join/7d: 22.7%
  - visitors_per_day/30d: 32.9%
  - visitors_per_day/7d: 31.3%
- duck18-arrival-idx: 0 differing values in non-approximate columns across 36 result sets; max deviation in approximate columns 37.0%
  - filtered_country_path/30d: 2.9%
  - filtered_country_path/7d: 16.8%
  - unique_visitors/30d: 12.8%
  - unique_visitors/7d: 3.9%
  - utm_campaigns_join/30d: 37.0%
  - utm_campaigns_join/7d: 22.7%
  - visitors_per_day/30d: 32.9%
  - visitors_per_day/7d: 31.3%
