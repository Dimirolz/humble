import { useQuery } from '@tanstack/react-query';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { useSearch } from '@tanstack/react-router';
import { AnalyticsCount, sourcesQueryOptions } from '../../api/dashboard';

type TopSourcesProps = {
  className?: string;
};

const calculatePercentages = (sources?: AnalyticsCount[]) => {
  if (!sources) return [];
  const total = sources.reduce((acc, curr) => acc + curr.Count, 0);
  return sources.map((source) => ({
    ...source,
    Percent: parseInt(((source.Count / total) * 100).toFixed(2)),
  }));
};

export const TopSources = ({ className }: TopSourcesProps) => {
  const { from, to } = useSearch({ from: '/' });
  const sourcesQuery = useQuery(sourcesQueryOptions(from, to));
  const sourcesData = calculatePercentages(sourcesQuery.data?.sources);
  return (
    <Card className={className} title="Sources">
      {sourcesData?.map((source) => (
        <DataRow
          hasBgAccent3Color
          key={source.Title}
          // icon={source.icon}
          title={source.Title === '' ? 'Direct / None' : source.Title}
          value={source.Count.toString()}
          percent={source.Percent}
        />
      ))}
    </Card>
  );
};
