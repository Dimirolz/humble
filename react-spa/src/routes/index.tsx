import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { dashboardQueryOptions, TopStat } from '../api/dashboard';

export const Route = createFileRoute('/')({
  component: Index,
  loader: ({ context: { queryClient } }) => {
    return queryClient.ensureQueryData(dashboardQueryOptions);
  },
});

function Index() {
  const dashboardQuery = useSuspenseQuery(dashboardQueryOptions);
  const dashboard = dashboardQuery.data;

  return (
    <div className="p-2 h-full">
      <h3 className="text-2xl font-bold">Welcome in Humble world!</h3>

      <ul>
        {dashboard?.metrics?.map((metric) => (
          <li key={metric.name}>
            <Metric metric={metric} />
          </li>
        ))}
      </ul>

      {/* Let's go with Chart.js for now */}
      {/* tried recharts and visx, but they are not good for now */}
    </div>
  );
}

function Metric({ metric }: { metric: TopStat }) {
  return (
    <div>
      {metric.name} - {metric.value}
    </div>
  );
}
