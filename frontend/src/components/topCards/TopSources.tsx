import { useQuery } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { sourcesQueryOptions } from '../../api/dashboard';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopSourcesProps = {
  className?: string;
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
