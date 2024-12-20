import { browsersQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopBrowsersProps = {
  className?: string;
};

export const TopBrowsers = ({ className }: TopBrowsersProps) => {
  const { data } = useRangeData(browsersQueryOptions);
  const browsersData = calculatePercentages(data?.browsers);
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
