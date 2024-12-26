import { eventsQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopEventsProps = {
  className?: string;
};

export const TopEvents = ({ className }: TopEventsProps) => {
  const { data } = useRangeData(eventsQueryOptions);
  return (
    <Card className={className} title="Events">
      {data?.map((event) => (
        <DataRow
          variant="short"
          key={event.Title}
          title={event.Title}
          value={Math.floor(event.Count).toString()}
          valueFormatter={(value) => {
            const num = Number(value);
            return num > 1000 ? `${(num / 1000).toFixed(1)}k` : value;
          }}
        />
      ))}
    </Card>
  );
};
