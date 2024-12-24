import { queryOptions } from '@tanstack/react-query';
import { apiClient } from './client';

export type TopStat = {
  change: number;
  graph_metric: 'pageviews' | 'visitors' | 'views_per_visit' | 'visit_duration' | 'engagement_rate';
  name: string;
  value: number;
  plot: number[];
};

type DashboardData = {
  from: string;
  to: string;
  labels: string[];
  metrics: TopStat[];
};

export type AnalyticsCount = {
  Title: string;
  Count: number;
}


export type ExtendedAnalyticsCount = {
  Title: string;
  Views: number;
  Visitors: number;
  AvgTime: number;
  EngagmentRate: number;
}

type PagesData = {
  entry_pages: AnalyticsCount[];
  top_pages: AnalyticsCount[];
  exit_pages: AnalyticsCount[];
}
// TODO: handle error
export const fetchDashboardData = async (from: string, to: string) => {
  return apiClient
    .get<DashboardData>(`api/top-stats?from=${from}&to=${to}`)
    .json();
};

export const dashboardQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['dashboard', from, to],
  staleTime: 1000,
  queryFn: () => fetchDashboardData(from, to),
})

type SourcesData = {
  sources: AnalyticsCount[];
}

export const fetchSourcesData = async (from: string, to: string) => {
  return apiClient
    .get<SourcesData>(`api/sources?from=${from}&to=${to}`)
    .json();
};

export const sourcesQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['sources', from, to],
  queryFn: () => fetchSourcesData(from, to),
})

export const fetchPagesData = async (from: string, to: string) => {
  return apiClient
    .get<PagesData>(`api/pages?from=${from}&to=${to}`)
    .json();
};

export const pagesQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['pages', from, to],
  queryFn: () => fetchPagesData(from, to),
})

export type Location = {
  cities: AnalyticsCount[];
  countries: AnalyticsCount[];
}

export const fetchLocationsData = async (from: string, to: string) => {
  return apiClient
    .get<Location>(`api/locations?from=${from}&to=${to}`)
    .json();
};

export const locationsQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['locations', from, to],
  queryFn: () => fetchLocationsData(from, to),
})


type Device = {
  device_sizes: AnalyticsCount[];
}

export const fetchDevicesData = async (from: string, to: string) => {
  return apiClient
    .get<Device>(`api/devices?from=${from}&to=${to}`)
    .json();
};

export const devicesQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['devices', from, to],
  queryFn: () => fetchDevicesData(from, to),
})

export type BrowsersData = {
  browsers: AnalyticsCount[];
}

export const fetchBrowsersData = async (from: string, to: string) => {
  return apiClient
    .get<BrowsersData>(`api/browsers?from=${from}&to=${to}`)
    .json();
};

export const browsersQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['browsers', from, to],
  queryFn: () => fetchBrowsersData(from, to),
})

type OSData = {
  operating_systems: AnalyticsCount[];
}

export type UTMData = {
  campaigns: ExtendedAnalyticsCount[];
  sources: ExtendedAnalyticsCount[];
  medium: ExtendedAnalyticsCount[];
  content: ExtendedAnalyticsCount[];
  terms: ExtendedAnalyticsCount[];
}

export const fetchUTMData = async (from: string, to: string) => {
  return apiClient
    .get<UTMData>(`api/utm?from=${from}&to=${to}`)
    .json();
};

export const utmQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['utm', from, to], 
  queryFn: () => fetchUTMData(from, to),
})


export type EventsData = {
  events: AnalyticsCount[];
}

export const fetchEventsData = async (from: string, to: string) => {
  return apiClient
    .get<EventsData>(`api/events?from=${from}&to=${to}`)
    .json();
};

export const eventsQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['events', from, to],
  queryFn: () => fetchEventsData(from, to),
})

export const fetchOSData = async (from: string, to: string) => {
  return apiClient
    .get<OSData>(`api/os?from=${from}&to=${to}`)
    .json();
};

export const osQueryOptions = (from: string, to: string) => queryOptions({
  queryKey: ['os', from, to],
  queryFn: () => fetchOSData(from, to),
})