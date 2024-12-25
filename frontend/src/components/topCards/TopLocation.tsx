import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { countriesQueryOptions } from '../../api/dashboard';
import { calculatePercentages } from '../../utils';
import { useRangeData } from '../../hooks/useRangeData';

type TopLocationsProps = {
  className?: string;
};

export const TopLocations = ({ className }: TopLocationsProps) => {
  const { data } = useRangeData(countriesQueryOptions);
  const locationsData = calculatePercentages(data);
  return (
    <Card className={className} title="Locations">
      {locationsData.map((location) => (
        <DataRow
          hasBgAccent3Color
          key={location.Title}
        //   isFlagIcon
        //   icon={location.icon}
          title={location.Title}
          value={location.Count.toString()}
          percent={location.Percent}
        />
      ))}
    </Card>
  );
};
