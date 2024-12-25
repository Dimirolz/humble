import { utmCampaignsQueryOptions } from "../../api/dashboard"
import { useRangeData } from "../../hooks/useRangeData"
import { calculatePercentages } from "../../utils"
// import { utmData } from "../../utils/data"
import { BarItem } from "../base/BarItem"
import { Card } from "../base/Card"
import { ValueWithPercent } from "../base/ValueWithPercent"

type TopUTMProps = {
  className?: string
}

// TODO: move to separate when finished
const DataTable = () => {
  const { data } = useRangeData(utmCampaignsQueryOptions);
  // const utmData = calculatePercentages(data?.campaigns);

  return (
    <table>
      <thead>
        <tr>
          <th className="text-left w-1/2 pb-4">Sources</th>
          <th className="text-right">Views</th>
          <th className="text-right">Visitors</th>
          <th className="text-right">Avg time</th>
          <th className="text-right">Engagement</th>
        </tr>
      </thead>
      <tbody>
        {data?.map((utm) => (
          <tr className="group" key={utm.Title}>
            <td className="pb-2">
              <BarItem className="min-h-[24px] py-[10px]" isLong title={utm.Title} 
              // percent={utm.views.percent}
               />
            </td>
            <td>
              <ValueWithPercent className="justify-end" value={utm.Views.toString()}
              //  percent={utm.views.percent}
                />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.Visitors.toString()}
              //  percent={utm.visitors.percent}
                />
            </td>
            <td>
              <ValueWithPercent className="justify-end" value={utm.AvgTime.toString()} />
            </td>
            <td>
              <ValueWithPercent className="justify-end" value={`${utm.EngagmentRate}%`} />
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
