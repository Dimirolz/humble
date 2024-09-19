import { useSuspenseQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from '@tanstack/react-router';
import { dashboardQueryOptions, TopStat } from '../api/dashboard';
import {
  VisXYContainer,
  VisLine,
  VisAxis,
  VisArea,
  VisCrosshair,
  VisTooltip,
} from '@unovis/react';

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
  }),
  loaderDeps: ({ search: { from, to } }) => ({ from, to }),
  loader: ({ context: { queryClient }, deps }) => {
    console.log(deps);
    return queryClient.ensureQueryData(
      dashboardQueryOptions(deps.from, deps.to),
    );
  },
});

interface DataRecord {
  date: Date;
  count: number;
}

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

  const visData = dashboard?.labels.map((label, i) => ({
    date: new Date(label),
    count: dashboard?.metrics.find(
      (metric) => metric.graph_metric === 'pageviews',
    )?.plot[i],
  }));

  const formatDate = (date: Date): string => {
    return new Intl.DateTimeFormat('en-US', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(date);
  };

  const x = (_: DataRecord, i: number) => i;
  const y = (d: DataRecord) => d.count;

  const formatNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 0 })
    .format;
  const formatNumberCompact = (value: number) => value.toString();

  const xTicks = (i: number) => {
    if (i === 0 || i === visData.length - 1 || !visData[i]) {
      return '';
    }

    return formatDate(new Date(visData[i].date));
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

      <h2>Unovis Chart</h2>
      <div
        id="npm-chart"
        className="bg-gradient-to-b dark:from-primary-400 dark:to-primary-500 from-primary-300 to-primary-400 p-4 -mx-4 sm:p-6 sm:-mx-6 sm:rounded-lg"
      >
        <VisXYContainer
          data={visData}
          className="h-96 bg-gray-100 rounded"
          width={600}
          padding={{ top: 15 }}
          margin={{ bottom: 15, left: 10 }}
        >
          <VisLine x={x} y={y} color="blue" />
          <VisArea x={x} y={y} color="blue" opacity={0.1} />

          <VisAxis
            type="x"
            x={x}
            tickFormat={(tick: number | Date, i: number, ticks: (number | Date)[]) =>
              xTicks(tick as number)
            }
          />
          <VisAxis
            type="y"
            tickFormat={(
              tick: number | Date,
            ) => (typeof tick === 'number' ? formatNumberCompact(tick) : '')}
          />

          <VisCrosshair
            color="green"
            template={(d: { date: Date; count: number }) =>
              `${formatDate(d.date)}: ${formatNumber(d.count)}`
            }
          />
          <VisTooltip />
        </VisXYContainer>
      </div>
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
