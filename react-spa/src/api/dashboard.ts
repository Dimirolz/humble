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
export const fetchDashboardData = async (from: string, to: string) => {
  return ky
    .get<DashboardData>(`/api/top-stats?from=${from}&to=${to}`)
    .json();
};

export const dashboardQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['dashboard', from, to],
  queryFn: () => fetchDashboardData(from, to),
})
