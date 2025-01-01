import { eventsQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopEventsProps = {
  className?: string
}

export const TopEvents = ({ className }: TopEventsProps) => {
  const { data } = useRangeData(eventsQueryOptions)
  return (
    <Card className={className} title="Events">
      {data?.map((event) => (
        <DataRow
          key={event.Title}
          title={event.Title}
          value={Math.floor(event.Count).toString()}
          valueFormatter={(value) => {
            const num = Number(value)
            return num > 1000 ? `${(num / 1000).toFixed(1)}k` : value
          }}
          variant="short"
        />
      ))}
    </Card>
  )
}
