import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from '@tanstack/react-router';
import {
  dashboardQueryOptions,
  devicesQueryOptions,
  locationsQueryOptions,
  pagesQueryOptions,
  TopStat,
} from '../api/dashboard';

import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
} from 'chart.js';
import { Line } from 'react-chartjs-2';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
);

export const Route = createFileRoute('/')({
  component: Index,
  validateSearch: (search) => ({
    from: z.string().default('2024-01-01').parse(search.from),
    to: z.string().default('2024-10-06').parse(search.to),
    device: z
      .enum(['browsers', 'operating_system', 'device_sizes'])
      .default('browsers')
      .parse(search.device),
    page: z
      .enum(['entry_pages', 'top_pages', 'exit_pages'])
      .default('entry_pages')
      .parse(search.page),
    location: z
      .enum(['cities', 'countries'])
      .default('cities')
      .parse(search.location),
  }),
  loaderDeps: ({ search: { from, to } }) => ({ from, to }),
  loader: async ({ context: { queryClient }, deps }) => {
    queryClient.prefetchQuery(pagesQueryOptions(deps.from, deps.to));
    queryClient.prefetchQuery(locationsQueryOptions(deps.from, deps.to));
    queryClient.prefetchQuery(devicesQueryOptions(deps.from, deps.to));
    return queryClient.ensureQueryData(
      dashboardQueryOptions(deps.from, deps.to),
    );
  },
});

function Index() {
  const { from, to } = useSearch({ from: '/' });
  const navigate = useNavigate({ from: '/' });

  const dashboardQuery = useSuspenseQuery(dashboardQueryOptions(from, to));
  const dashboard = dashboardQuery.data;

  const data = {
    labels: dashboard?.labels,
    datasets: [
      {
        data: dashboard?.metrics.find(
          (metric) => metric.graph_metric === 'pageviews',
        )?.plot,
        label: 'Pageviews',
        borderColor: 'rgb(255, 99, 132)',
        backgroundColor: 'rgba(255, 99, 132, 0.5)',
      },
    ],
  };

  return (
    <div className="p-2 h-full">
      <h3 className="text-2xl font-bold">Welcome in Humble world!</h3>
      <input
        type="date"
        name="from"
        value={from}
        onChange={(e) =>
          navigate({
            search: (search) => ({ ...search, from: e.target.value }),
          })
        }
      />
      <input
        type="date"
        name="to"
        value={to}
        onChange={(e) =>
          navigate({ search: (search) => ({ ...search, to: e.target.value }) })
        }
      />

      <ul className="flex gap-2 pt-4">
        {dashboard?.metrics?.map((metric) => (
          <li key={metric.name}>
            <Metric metric={metric} />
          </li>
        ))}
      </ul>
      <div className="w-[600px]">
        <Line data={data} />
      </div>

      <div className="flex gap-4">
        <Pages />
        <Locations />
        <Devices />
      </div>
    </div>
  );
}

function Devices() {
  const { from, to, device } = useSearch({ from: '/' });
  const navigate = useNavigate({ from: '/' });

  const devicesQuery = useQuery(devicesQueryOptions(from, to));
  const devices = devicesQuery.data;

  const currentDevices = devices?.[device];
  return (
    <div>
      <select
        value={device}
        onChange={(e) =>
          navigate({
            search: (search) => ({
              ...search,
              device: e.target.value as 'browsers' | 'operating_system' | 'device_sizes',
            }),
          })
        }
      >
        <option value="browsers">Browsers</option>
        <option value="operating_system">Operating Systems</option>
        <option value="device_sizes">Device Sizes</option>
      </select>
      {devicesQuery.isLoading ? (
        <p>Loading...</p>
      ) : (
        currentDevices?.map((device) => (
          <p key={device.Title}>
            {device.Title} - {device.Count}
          </p>
        ))
      )}
    </div>
  );
}

function Locations() {
  const { from, to, location } = useSearch({ from: '/' });
  const navigate = useNavigate({ from: '/' });

  const locationsQuery = useQuery(locationsQueryOptions(from, to));
  const locations = locationsQuery.data;

  const currentLocations = locations?.[location];
  return (
    <div>
      <select
        value={location}
        onChange={(e) =>
          navigate({
            search: (search) => ({
              ...search,
              location: e.target.value as 'cities' | 'countries',
            }),
          })
        }
      >
        <option value="cities">Cities</option>
        <option value="countries">Countries</option>
      </select>
      {locationsQuery.isLoading ? (
        <p>Loading...</p>
      ) : (
        currentLocations?.map((loc) => (
          <p key={loc.Title}>
            {loc.Title} - {loc.Count}
          </p>
        ))
      )}
    </div>
  );
}

function Pages() {
  const { from, to, page } = useSearch({ from: '/' });
  const navigate = useNavigate({ from: '/' });

  const pagesQuery = useQuery(pagesQueryOptions(from, to));
  const pages = pagesQuery.data;

  const currentPages = pages?.[page];
  return (
    <div>
      <select
        value={page}
        onChange={(e) =>
          navigate({
            search: (search) => ({
              ...search,
              page: e.target.value as
                | 'entry_pages'
                | 'top_pages'
                | 'exit_pages',
            }),
          })
        }
      >
        <option value="entry_pages">Entry Pages</option>
        <option value="top_pages">Top Pages</option>
        <option value="exit_pages">Exit Pages</option>
      </select>
      {pagesQuery.isLoading ? (
        <p>Loading...</p>
      ) : (
        currentPages?.map((page) => <p key={page.Pathname}>{page.Pathname} : {page.Count}</p>)
      )}
    </div>
  );
}

function Metric({ metric }: { metric: TopStat }) {
  return (
    <div>
      <p>{metric.name}</p>
      <p className="text-md font-bold">{metric.value}</p>
    </div>
  );
}
