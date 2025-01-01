import { queryOptions } from '@tanstack/react-query'

import { apiClient } from '@/api/client'

type TopStat = {
  change: number
  graph_metric:
    | 'pageviews'
    | 'visitors'
    | 'views_per_visit'
    | 'visit_duration'
    | 'engagement_rate'
  name: string
  value: number
  plot: number[]
}

type DashboardData = {
  from: string
  to: string
  labels: string[]
  metrics: TopStat[]
}

type AnalyticsCount = {
  Title: string
  Count: number
  Percent?: number
}

type ExtendedAnalyticsCount = {
  Title: string
  Views: number
  Visitors: number
  AvgTime: number
  EngagmentRate: number
  ViewsPercent: number
  VisitorsPercent: number
}

const createApiRequest = <T>(endpoint: string) => {
  return async (from: string, to: string): Promise<T> => {
    return apiClient.get<T>(`api/${endpoint}?from=${from}&to=${to}`).json()
  }
}

// Create a generic function to generate query options
const createQueryOptions = <T>(
  endpoint: string,
  staleTime?: number,
  refetchInterval?: number
) => {
  const fetcher = createApiRequest<T>(endpoint)
  return (from: string, to: string) =>
    queryOptions({
      queryKey: [endpoint, from, to],
      queryFn: () => fetcher(from, to),
      staleTime,
      refetchInterval,
    })
}

// Define endpoints configuration
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type EndpointConfig<T> = {
  path: string
  staleTime?: number
  refetchInterval?: number
}

const endpoints = {
  dashboard: {
    path: 'top-stats',
    staleTime: 1000,
  } as EndpointConfig<DashboardData>,
  entryPages: { path: 'entry-pages', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  exitPages: { path: 'exit-pages', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  topPages: { path: 'top-pages', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  sources: { path: 'sources', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  devices: { path: 'devices', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  online: {
    path: 'online',
    staleTime: 1000,
  } as EndpointConfig<number>,
  browsers: { path: 'browsers', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  operatingSystems: {
    path: 'operating-systems',
    staleTime: 2000,
  } as EndpointConfig<AnalyticsCount[]>,
  events: { path: 'events', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  cities: { path: 'cities', staleTime: 2000 } as EndpointConfig<
    AnalyticsCount[]
  >,
  countries: {
    path: 'countries',
    staleTime: 2000,
  } as EndpointConfig<AnalyticsCount[]>,
  utmCampaigns: {
    path: 'utm-campaigns',
    staleTime: 2000,
  } as EndpointConfig<ExtendedAnalyticsCount[]>,
  utmSources: {
    path: 'utm-sources',
    staleTime: 2000,
  } as EndpointConfig<ExtendedAnalyticsCount[]>,
  utmMedium: {
    path: 'utm-medium',
    staleTime: 2000,
  } as EndpointConfig<ExtendedAnalyticsCount[]>,
  utmContent: {
    path: 'utm-content',
    staleTime: 2000,
  } as EndpointConfig<ExtendedAnalyticsCount[]>,
  utmTerms: {
    path: 'utm-terms',
    staleTime: 2000,
  } as EndpointConfig<ExtendedAnalyticsCount[]>,
} as const

// Generate API functions and query options
type Endpoints = typeof endpoints
type EndpointKeys = keyof Endpoints

type ApiQueries = {
  [K in EndpointKeys as `${K}QueryOptions`]: ReturnType<
    typeof createQueryOptions<
      Endpoints[K] extends EndpointConfig<infer T> ? T : never
    >
  >
}

// Generate all API functions and query options
const api = Object.entries(endpoints).reduce((acc, [key, config]) => {
  return {
    ...acc,
    [`${key}QueryOptions`]: createQueryOptions(
      config.path,
      config.staleTime,
      config.refetchInterval
    ),
  }
}, {}) as ApiQueries

// Export all generated functions
export const {
  browsersQueryOptions,
  citiesQueryOptions,
  countriesQueryOptions,
  dashboardQueryOptions,
  devicesQueryOptions,
  entryPagesQueryOptions,
  eventsQueryOptions,
  exitPagesQueryOptions,
  onlineQueryOptions,
  operatingSystemsQueryOptions,
  sourcesQueryOptions,
  topPagesQueryOptions,
  utmCampaignsQueryOptions,
  utmContentQueryOptions,
  utmMediumQueryOptions,
  utmSourcesQueryOptions,
  utmTermsQueryOptions,
} = api

// Re-export types that are used by consumers
export type { TopStat, AnalyticsCount, ExtendedAnalyticsCount }
