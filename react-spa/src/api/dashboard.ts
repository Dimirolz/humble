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

type Page = {
  Pathname: string;
  Count: number;
}

type PagesData = {
  entry_pages: Page[];
  top_pages: Page[];
  exit_pages: Page[];
}

const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
})

// TODO: handle error
export const fetchDashboardData = async (from: string, to: string) => {
  return kyInstance
    .get<DashboardData>(`api/top-stats?from=${from}&to=${to}`)
    .json();
};

export const dashboardQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['dashboard', from, to],
  queryFn: () => fetchDashboardData(from, to),
})

export const fetchPagesData = async (from: string, to: string) => {
  return kyInstance
    .get<PagesData>(`api/pages?from=${from}&to=${to}`)
    .json();
};

export const pagesQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['pages', from, to],
  queryFn: () => fetchPagesData(from, to),
})

type Location = {
  cities: {
    Title: string;
    Count: number;
  }[];
  countries: {
    Title: string;
    Count: number;
  }[];
}

export const fetchLocationsData = async (from: string, to: string) => {
  return kyInstance
    .get<Location>(`api/locations?from=${from}&to=${to}`)
    .json();
};

export const locationsQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['locations', from, to],
  queryFn: () => fetchLocationsData(from, to),
})


type Device = {
  browsers: {
    Title: string;
    Count: number;
  }[];
  operating_system: {
    Title: string;
    Count: number;
  }[];
  device_sizes: {
    Title: string;
    Count: number;
  }[];
}

export const fetchDevicesData = async (from: string, to: string) => {
  return kyInstance
    .get<Device>(`api/devices?from=${from}&to=${to}`)
    .json();
};

export const devicesQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['devices', from, to],
  queryFn: () => fetchDevicesData(from, to),
})