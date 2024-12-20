import { sourcesQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopSourcesProps = {
  className?: string;
};


export const TopSources = ({ className }: TopSourcesProps) => {
  const { data } = useRangeData(sourcesQueryOptions);
  const sourcesData = calculatePercentages(data?.sources);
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
