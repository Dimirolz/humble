import { browserData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopBrowsersProps = {
  className?: string
}

export const TopBrowsers = ({ className }: TopBrowsersProps) => {
  return (
    <Card className={className} title="Browsers">
      {browserData.map((browser) => (
        <DataRow key={browser.title} icon={browser.icon} variant="short" title={browser.title} value={browser.value} percent={browser.percent} />
      ))}
    </Card>
  )
}
