import { topPagesQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopPagesProps = {
  className?: string
}

export const TopPages = ({ className }: TopPagesProps) => {
  const { data } = useRangeData(topPagesQueryOptions)
  return (
    <Card className={className} title="Top Pages">
      {data?.map((page) => (
        <DataRow
          key={page.Title}
          percent={page.Percent}
          title={page.Title}
          value={page.Count.toString()}
        />
      ))}
    </Card>
  )
}
