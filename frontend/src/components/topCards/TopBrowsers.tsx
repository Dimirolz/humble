import { browsersQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopBrowsersProps = {
  className?: string;
};

const browserIcons: Record<string, string> = {
  'chrome': 'chrome.svg',
  'firefox': 'firefox.svg',
  'safari': 'safari.svg',
  'opera': 'opera.svg',
  'tor': 'tor.svg',
}

export const TopBrowsers = ({ className }: TopBrowsersProps) => {
  const { data } = useRangeData(browsersQueryOptions);
  const browsersData = calculatePercentages(data);
  return (
    <Card className={className} title="Browsers">
      {browsersData.map((browser) => (
        <DataRow
          key={browser.Title}
          icon={browserIcons[browser.Title.toLowerCase()] || ''}
          variant="short"
          title={browser.Title}
          value={browser.Count.toString()}
          percent={browser.Percent}
        />
      ))}
    </Card>
  );
};
