import { utmData } from "../../utils/data"
import { BarItem } from "../base/BarItem"
import { Card } from "../base/Card"
import { ValueWithPercent } from "../base/ValueWithPercent"

type TopUTMProps = {
  className?: string
}

// TODO: move to separate when finished
const DataTable = () => {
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
        {utmData.map((utm) => (
          <tr className="group">
            <td className="pb-2">
              <BarItem className="min-h-[24px] py-[10px]" isLong title={utm.title} percent={utm.views.percent} />
            </td>
            <td>
              <ValueWithPercent className="justify-end" value={utm.views.value} percent={utm.views.percent} />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.visitors.value} percent={utm.visitors.percent} />
            </td>
            <td className="text-right">
              <div className="flex justify-end">
                <span className="text-[18px] group-hover:text-accent transition-all group-hover:-translate-x-1">{utm.avgTime}</span>
              </div>
            </td>
            <td className="text-right">
              <div className="flex justify-end">
                <span className="text-[18px] group-hover:text-accent transition-all group-hover:-translate-x-1">{utm.engagement}%</span>
              </div>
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
