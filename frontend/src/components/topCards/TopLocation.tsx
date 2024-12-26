import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { countriesQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';

type TopLocationsProps = {
  className?: string;
};

export const TopLocations = ({ className }: TopLocationsProps) => {
  const { data } = useRangeData(countriesQueryOptions);
  return (
    <Card className={className} title="Locations">
      {data?.map((location) => (
        <DataRow
          hasBgAccent3Color
          key={location.Title}
          isFlagIcon
          icon={location.Title}
          title={location.Title}
          value={location.Count.toString()}
          percent={location.Percent}
        />
      ))}
    </Card>
  );
};
