import { sourcesData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopSourcesProps = {
  className?: string
}

export const TopSources = ({ className }: TopSourcesProps) => {
  return (
    <Card className={className} title="Sources">
      {sourcesData.map((source) => (
        <DataRow hasBgAccent3Color key={source.title} icon={source.icon} title={source.title} value={source.value} percent={source.percent} />
      ))}
    </Card>
  )
}