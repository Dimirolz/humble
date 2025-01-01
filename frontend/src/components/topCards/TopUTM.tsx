import { utmCampaignsQueryOptions } from '@/api/dashboard'
import EngagementIcon from '@/assets/engagement.svg?react'
import EyeIcon from '@/assets/eyeSmall.svg?react'
import TimeIcon from '@/assets/timeQuarter.svg?react'
import UserIcon from '@/assets/user.svg?react'
import { BarItem } from '@/components/base/BarItem'
import { Card } from '@/components/base/Card'
import { ValueWithPercent } from '@/components/base/ValueWithPercent'
import { useIntersectionObserver } from '@/hooks/useIntersectionObserver'
import { useRangeData } from '@/hooks/useRangeData'

type TopUTMProps = {
  className?: string
}

const DataTable = () => {
  const { isIntersecting, targetRef } =
    useIntersectionObserver<HTMLTableElement>({
      rootMargin: '100px',
      threshold: 0.1,
    })

  const { data } = useRangeData(utmCampaignsQueryOptions, {
    enabled: isIntersecting,
  })

  return (
    <table className="min-h-[200px]" ref={targetRef}>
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
                percent={utm.ViewsPercent}
                title={utm.Title}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                percent={utm.ViewsPercent}
                value={utm.Views.toString()}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                percent={utm.VisitorsPercent}
                value={utm.Visitors.toString()}
              />
            </td>
            <td>
              <ValueWithPercent
                className="justify-end"
                isTime
                value={utm.AvgTime.toString()}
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
  )
}

export const TopUTM = ({ className }: TopUTMProps) => {
  return (
    <Card className={className} title="UTM Tags">
      <DataTable />
    </Card>
  )
}
