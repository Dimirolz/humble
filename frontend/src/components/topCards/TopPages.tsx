import { useQuery } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { pagesQueryOptions } from '../../api/dashboard';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { calculatePercentages } from '../../utils';

type TopPagesProps = {
  className?: string;
};

export const TopPages = ({ className }: TopPagesProps) => {
  const { from, to } = useSearch({ from: '/' });
  const pagesQuery = useQuery(pagesQueryOptions(from, to));
  const pagesData = calculatePercentages(pagesQuery.data?.top_pages);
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
