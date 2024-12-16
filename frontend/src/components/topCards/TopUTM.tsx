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
          <th className="text-left">Sources</th>
          <th className="text-right">Views</th>
          <th className="text-right">Visitors</th>
          <th className="text-right">Avg time</th>
          <th className="text-right">Engagement</th>
        </tr>
      </thead>
      <tbody>
        {utmData.map((utm) => (
          <tr className="group">
            <td>
              <BarItem isLong title={utm.title} percent={utm.views.percent} />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.views.value} percent={utm.views.percent} />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.visitors.value} percent={utm.visitors.percent} />
            </td>
            <td className="text-right">
              <span className="text-[18px]">{utm.avgTime}</span>
            </td>
            <td className="text-right">
              <span className="text-[18px]">{utm.engagement}%</span>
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
