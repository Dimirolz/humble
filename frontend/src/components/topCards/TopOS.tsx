import { operatingSystemsQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopOSProps = {
  className?: string;
};

const osIcons: Record<string, string> = {
    'windows': 'windows.svg',
    'macos': 'macos.svg',
    'linux': 'linux.png',
    'ios': 'ios.svg',
    'android': 'android.svg',
}

export const TopOS = ({ className }: TopOSProps) => {
  const { data } = useRangeData(operatingSystemsQueryOptions);
  const osData = calculatePercentages(data);
  return (
    <Card className={className} title="OS">
      {osData.map((os) => (
        <DataRow
          key={os.Title}
          icon={osIcons[os.Title.toLowerCase()] || ''}
          variant="short"
          title={os.Title}
          value={os.Count.toString()}
          percent={os.Percent}
        />
      ))}
    </Card>
  );
};
