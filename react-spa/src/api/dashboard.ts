import { queryOptions } from '@tanstack/react-query';
import ky from 'ky';

export type TopStat = {
  change: number;
  name: 'pageviews' | 'visitors' | 'visits' | 'views_per_visit' | 'visit_duration' | 'bounce_rate';
  value: number;
  graph_metric: string;
  plot: number[];
};

type DashboardData = {
  from: string;
  to: string;
  labels: string[];
  metrics: TopStat[];
};

// TODO: handle error
export const fetchDashboardData = async () => {
  return ky
    .get<DashboardData>('/api/top-stats?from=2024-01-01&to=2024-10-30')
    .json();
};

export const dashboardQueryOptions = queryOptions({
  queryKey: ['dashboard'],
  queryFn: () => fetchDashboardData(),
})
