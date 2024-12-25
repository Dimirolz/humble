import { operatingSystemsQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopOSProps = {
  className?: string;
};

export const TopOS = ({ className }: TopOSProps) => {
  const { data } = useRangeData(operatingSystemsQueryOptions);
  const osData = calculatePercentages(data);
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
