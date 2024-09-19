import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from '@tanstack/react-router';
import { z } from 'zod';
import {
  dashboardQueryOptions,
  devicesQueryOptions,
  locationsQueryOptions,
  pagesQueryOptions,
  TopStat,
} from '../api/dashboard';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Line } from 'react-chartjs-2';

import {
  CategoryScale,
  Chart as ChartJS,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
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

  const [selectedMetrics, setSelectedMetrics] = useState(['pageviews']);

  const data = useMemo(
    () => ({
      labels: dashboard?.labels,
      datasets: selectedMetrics.map((metricName, index) => {
        const metric = dashboard?.metrics.find(
          (m) => m.graph_metric === metricName,
        );
        return {
          data: metric?.plot,
          label: metric?.name,
          borderColor: `hsl(${index * 60}, 70%, 50%)`,
          backgroundColor: `hsla(${index * 60}, 70%, 50%, 0.5)`,
          yAxisID: 'y_' + metricName,
        };
      }),
    }),
    [dashboard, selectedMetrics],
  );

  const toggleMetric = useCallback((metricName: string) => {
    setSelectedMetrics((prev) =>
      prev.includes(metricName)
        ? prev.filter((m) => m !== metricName)
        : [...prev, metricName],
    );
  }, []);

  useEffect(() => {}, [data]);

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
            <Metric
              metric={metric}
              isSelected={selectedMetrics.includes(metric.graph_metric)}
              onClick={() => toggleMetric(metric.graph_metric)}
            />
          </li>
        ))}
      </ul>
      <div className="w-[600px]">
        <Line
          data={data}
          id="chart"
          options={{
            // @TODO: refactor this
            scales: {
              y_pageviews: {
                type: 'linear',
                display: true,
              },
              y_visits: {
                type: 'linear',
                display: false,
              },
              y_visitors: {
                type: 'linear',
                display: false,
              },
              y_bounce_rate: {
                type: 'linear',
                display: false,
              },
              y_sessions: {
                type: 'linear',
                display: false,
              },
              y_views_per_visit: {
                type: 'linear',
                display: false,
              },
              y_visit_duration: {
                type: 'linear',
                display: false,
              },
            },
            interaction: {
              mode: 'index',
              intersect: false,
            },
            plugins: {
              tooltip: {
                mode: 'index',
                intersect: false,
              },
            },
          }}
        />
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
              device: e.target.value as
                | 'browsers'
                | 'operating_system'
                | 'device_sizes',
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
        currentPages?.map((page) => (
          <p key={page.Pathname}>
            {page.Pathname} : {page.Count}
          </p>
        ))
      )}
    </div>
  );
}

function Metric({
  metric,
  onClick,
  isSelected,
}: {
  metric: TopStat;
  onClick: () => void;
  isSelected: boolean;
}) {
  return (
    <button className="flex flex-col items-start gap" onClick={onClick}>
      <p>{metric.name}</p>
      <p className="text-md font-bold">{metric.value}</p>
      {isSelected && <p>Selected</p>}
    </button>
  );
}
