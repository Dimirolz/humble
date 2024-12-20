import { pagesQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopPagesProps = {
  className?: string;
};

export const TopPages = ({ className }: TopPagesProps) => {
  const { data } = useRangeData(pagesQueryOptions);
  const pagesData = calculatePercentages(data?.top_pages);
  return (
    <Card className={className} title="Top Pages">
      {pagesData?.map((page) => (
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
