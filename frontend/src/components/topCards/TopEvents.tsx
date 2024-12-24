import { eventsQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopEventsProps = {
  className?: string;
};

export const TopEvents = ({ className }: TopEventsProps) => {
  const { data } = useRangeData(eventsQueryOptions);
  const eventsData = calculatePercentages(data?.events);
  return (
    <Card className={className} title="Events">
      {eventsData.map((event) => (
        <DataRow
          variant="short"
          key={event.Title}
          title={event.Title}
          value={event.Count.toString()}
        />
      ))}
    </Card>
  );
};
