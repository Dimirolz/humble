import { useSuspenseQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from '@tanstack/react-router';
import { dashboardQueryOptions, TopStat } from '../api/dashboard';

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
          navigate({ search: (search) => ({ ...search, from: e.target.value }) })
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
