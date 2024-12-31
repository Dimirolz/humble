import { createFileRoute, redirect } from '@tanstack/react-router';
import { Metrics } from '../components/Metrics';
import { Header } from '../components/Header';
import { z } from 'zod';
import { TopSources } from '../components/topCards/TopSources';
import { TopPages } from '../components/topCards/TopPages';
import { TopDevices } from '../components/topCards/TopDevices';
import { TopOS } from '../components/topCards/TopOS';
import { TopLocations } from '../components/topCards/TopLocation';
import { TopUTM } from '../components/topCards/TopUTM';
import { TopEvents } from '../components/topCards/TopEvents';
import { TopBrowsers } from '../components/topCards/TopBrowsers';
import { MainChart } from '../components/MainChart';
import {
  browsersQueryOptions,
  dashboardQueryOptions,
  devicesQueryOptions,
  eventsQueryOptions,
  countriesQueryOptions,
  operatingSystemsQueryOptions,
  sourcesQueryOptions,
  topPagesQueryOptions,
} from '../api/dashboard';
import { useRangeData } from '../hooks/useRangeData';

const today = new Date();
export const todayPretty = today.toISOString().split('T')[0];
export const thirtyDaysAgoPretty = new Date(today.setDate(today.getDate() - 30))
  .toISOString()
  .split('T')[0];

const searchSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  device: z.enum(['browsers', 'operating_system', 'device_sizes']).optional(),
  page: z.enum(['entry_pages', 'top_pages', 'exit_pages']).optional(),
  location: z.enum(['cities', 'countries']).optional(),
});

const searchSchemaWithDefaults = searchSchema.extend({
  from: z.string().default(thirtyDaysAgoPretty),
  to: z.string().default(todayPretty),
  device: z
    .enum(['browsers', 'operating_system', 'device_sizes'])
    .default('browsers'),
  page: z
    .enum(['entry_pages', 'top_pages', 'exit_pages'])
    .default('entry_pages'),
  location: z.enum(['cities', 'countries']).default('cities'),
});

export const Route = createFileRoute('/')({
  component: Index,
  validateSearch: (search) => searchSchema.parse(search),
  beforeLoad: ({ search }) => {
    const parsed = searchSchemaWithDefaults.parse(search);
    const hasChanges = Object.entries(parsed).some(
      ([key, value]) => (search as any)[key] !== value,
    );

    if (hasChanges) {
      throw redirect({
        to: '/',
        search: parsed,
      });
    }
  },
  loaderDeps: ({ search: { from, to } }) => ({ from, to }),
  loader: async ({ context: { queryClient }, deps }) => {
    const from = deps.from ?? thirtyDaysAgoPretty;
    const to = deps.to ?? todayPretty;
    queryClient.prefetchQuery(topPagesQueryOptions(from, to));
    queryClient.prefetchQuery(countriesQueryOptions(from, to));
    queryClient.prefetchQuery(devicesQueryOptions(from, to));
    queryClient.prefetchQuery(eventsQueryOptions(from, to));
    queryClient.prefetchQuery(operatingSystemsQueryOptions(from, to));
    queryClient.prefetchQuery(browsersQueryOptions(from, to));
    queryClient.prefetchQuery(sourcesQueryOptions(from, to));
    return queryClient.ensureQueryData(
      dashboardQueryOptions(from, to),
    );
  },
});

function Index() {
  const { data: dashboardData } = useRangeData(dashboardQueryOptions);
  return (
    <div className="bg-background h-full w-full text-textColor pb-6">
      <div className="container">
        <Header />
        <div className="grid grid-cols-6 gap-6">
          <Metrics metrics={dashboardData!.metrics} className="col-span-6" />
          <MainChart
            labels={dashboardData!.labels}
            metrics={dashboardData!.metrics}
            className="col-span-6"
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
  );
}
