import { topPagesQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopPagesProps = {
  className?: string;
};

export const TopPages = ({ className }: TopPagesProps) => {
  const { data } = useRangeData(topPagesQueryOptions);
  return (
    <Card className={className} title="Top Pages">
      {data?.map((page) => (
        <DataRow
          title={page.Title}
          key={page.Title}
          value={page.Count.toString()}
          percent={page.Percent}
        />
      ))}
    </Card>
  );
};
