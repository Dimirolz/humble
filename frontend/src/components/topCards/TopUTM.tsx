import { utmCampaignsQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { useIntersectionObserver } from '../../hooks/useIntersectionObserver';
import TimeIcon from '../../assets/timeQuarter.svg?react';
import EngagementIcon from '../../assets/engagement.svg?react';
import UserIcon from '../../assets/user.svg?react';
import EyeIcon from '../../assets/eyeSmall.svg?react';
import { BarItem } from '../base/BarItem';
import { Card } from '../base/Card';
import { ValueWithPercent } from '../base/ValueWithPercent';

type TopUTMProps = {
  className?: string;
};

const DataTable = () => {
  const { targetRef, isIntersecting } =
    useIntersectionObserver<HTMLTableElement>({
      threshold: 0.1,
      rootMargin: '100px',
    });

  const { data } = useRangeData(utmCampaignsQueryOptions, {
    enabled: isIntersecting,
  });

  return (
    <table ref={targetRef} className="min-h-[200px]">
      <thead>
        <tr className="text-textDark tp-normal">
          <th className="text-left w-1/2 pb-4">Sources</th>
          <th className="text-right">
            <span className="flex justify-end items-center gap-2">
              <UserIcon />
              Visitors
            </span>
          </th>
          <th className="text-right">
            <span className="flex justify-end items-center gap-2">
              <EyeIcon />
              Views
            </span>
          </th>
          <th className="text-right">
            <span className="flex justify-end items-center gap-2">
              <TimeIcon />
              Avg time
            </span>
          </th>
          <th className="text-right">
            <span className="flex justify-end items-center gap-2">
              <EngagementIcon />
              Engagement
            </span>
          </th>
        </tr>
      </thead>
      <tbody>
        {data?.map((utm) => (
          <tr className="group" key={utm.Title}>
            <td className="pb-2">
              <BarItem
                className="min-h-[24px] py-[10px]"
                isLong
                title={utm.Title}
                percent={utm.ViewsPercent}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                value={utm.Views.toString()}
                percent={utm.ViewsPercent}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                value={utm.Visitors.toString()}
                percent={utm.VisitorsPercent}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                value={utm.AvgTime.toString()}
                isTime
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                value={Math.floor(utm.EngagmentRate * 100).toString()}
                valueFormatter={(value) => `${value}%`}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

export const TopUTM = ({ className }: TopUTMProps) => {
  return (
    <Card className={className} title="UTM Tags">
      <DataTable />
    </Card>
  );
};
