import { countriesQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopLocationsProps = {
  className?: string
}

export const TopLocations = ({ className }: TopLocationsProps) => {
  const { data } = useRangeData(countriesQueryOptions)
  return (
    <Card className={className} title="Locations">
      {data?.map((location) => (
        <DataRow
          hasBgAccent3Color
          icon={location.Title}
          isFlagIcon
          key={location.Title}
          percent={location.Percent}
          title={location.Title}
          value={location.Count.toString()}
        />
      ))}
    </Card>
  )
}
