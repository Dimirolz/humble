import { useSearch } from '@tanstack/react-router';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';
import { useQuery } from '@tanstack/react-query';
import { browsersQueryOptions } from '../../api/dashboard';
import { calculatePercentages } from '../../utils';

type TopBrowsersProps = {
  className?: string;
};

export const TopBrowsers = ({ className }: TopBrowsersProps) => {
  const { from, to } = useSearch({ from: '/' });
  const browsersQuery = useQuery(browsersQueryOptions(from, to));
  const browsersData = calculatePercentages(browsersQuery.data?.browsers);
  return (
    <Card className={className} title="Browsers">
      {browsersData.map((browser) => (
        <DataRow
          key={browser.Title}
          // icon={browser.icon}
          variant="short"
          title={browser.Title}
          value={browser.Count.toString()}
          percent={browser.Percent}
        />
      ))}
    </Card>
  );
};
