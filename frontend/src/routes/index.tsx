import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'

import {
  browsersQueryOptions,
  countriesQueryOptions,
  dashboardQueryOptions,
  devicesQueryOptions,
  eventsQueryOptions,
  operatingSystemsQueryOptions,
  sourcesQueryOptions,
  topPagesQueryOptions,
} from '@/api/dashboard'
import { Header } from '@/components/Header'
import { MainChart } from '@/components/MainChart'
import { Metrics } from '@/components/Metrics'
import { TopBrowsers } from '@/components/topCards/TopBrowsers'
import { TopDevices } from '@/components/topCards/TopDevices'
import { TopEvents } from '@/components/topCards/TopEvents'
import { TopLocations } from '@/components/topCards/TopLocation'
import { TopOS } from '@/components/topCards/TopOS'
import { TopPages } from '@/components/topCards/TopPages'
import { TopSources } from '@/components/topCards/TopSources'
import { TopUTM } from '@/components/topCards/TopUTM'
import { useRangeData } from '@/hooks/useRangeData'

const today = new Date()
export const todayPretty = today.toISOString().split('T')[0]
export const thirtyDaysAgoPretty = new Date(today.setDate(today.getDate() - 30))
  .toISOString()
  .split('T')[0]

const searchSchema = z.object({
  device: z.enum(['browsers', 'operating_system', 'device_sizes']).optional(),
  from: z.string().optional(),
  location: z.enum(['cities', 'countries']).optional(),
  page: z.enum(['entry_pages', 'top_pages', 'exit_pages']).optional(),
  to: z.string().optional(),
})

const searchSchemaWithDefaults = searchSchema.extend({
  device: z
    .enum(['browsers', 'operating_system', 'device_sizes'])
    .default('browsers'),
  from: z.string().default(thirtyDaysAgoPretty),
  location: z.enum(['cities', 'countries']).default('cities'),
  page: z
    .enum(['entry_pages', 'top_pages', 'exit_pages'])
    .default('entry_pages'),
  to: z.string().default(todayPretty),
})

export const Route = createFileRoute('/')({
  beforeLoad: ({ search }) => {
    const parsed = searchSchemaWithDefaults.parse(search)
    const hasChanges = Object.entries(parsed).some(
      ([key, value]) => (search as any)[key] !== value
    )

    if (hasChanges) {
      throw redirect({
        search: parsed,
        to: '/',
      })
    }
  },
  component: Index,
  loader: async ({ context: { queryClient }, deps }) => {
    const from = deps.from ?? thirtyDaysAgoPretty
    const to = deps.to ?? todayPretty
    queryClient.prefetchQuery(topPagesQueryOptions(from, to))
    queryClient.prefetchQuery(countriesQueryOptions(from, to))
    queryClient.prefetchQuery(devicesQueryOptions(from, to))
    queryClient.prefetchQuery(eventsQueryOptions(from, to))
    queryClient.prefetchQuery(operatingSystemsQueryOptions(from, to))
    queryClient.prefetchQuery(browsersQueryOptions(from, to))
    queryClient.prefetchQuery(sourcesQueryOptions(from, to))
    return queryClient.ensureQueryData(dashboardQueryOptions(from, to))
  },
  loaderDeps: ({ search: { from, to } }) => ({ from, to }),
  validateSearch: (search) => searchSchema.parse(search),
})

function Index() {
  const { data: dashboardData } = useRangeData(dashboardQueryOptions)
  return (
    <div className="bg-background h-full w-full text-textColor pb-6">
      <div className="container">
        <Header />
        <div className="grid grid-cols-6 gap-6">
          <Metrics className="col-span-6" metrics={dashboardData!.metrics} />
          <MainChart
            className="col-span-6"
            labels={dashboardData!.labels}
            metrics={dashboardData!.metrics}
          />
          <TopSources className="col-span-3" />
          <TopPages className="col-span-3" />
          <TopBrowsers className="col-span-2" />
          <TopDevices className="col-span-2" />
          <TopOS className="col-span-2" />
          <TopLocations className="col-span-3" />
          <TopEvents className="col-span-3" />
          <TopUTM className="col-span-6" />
        </div>
      </div>
    </div>
  )
}
