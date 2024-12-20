import { useQuery } from '@tanstack/react-query';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { osQueryOptions } from '../../api/dashboard';
import { useSearch } from '@tanstack/react-router';
import { calculatePercentages } from '../../utils';

type TopOSProps = {
  className?: string;
};

export const TopOS = ({ className }: TopOSProps) => {
  const { from, to } = useSearch({ from: '/' });
  const osQuery = useQuery(osQueryOptions(from, to));
  const osData = calculatePercentages(osQuery.data?.operating_systems);
  return (
    <Card className={className} title="OS">
      {osData.map((os) => (
        <DataRow
          key={os.Title}
          //   icon={os.icon}
          variant="short"
          title={os.Title}
          value={os.Count.toString()}
          percent={os.Percent}
        />
      ))}
    </Card>
  );
};
