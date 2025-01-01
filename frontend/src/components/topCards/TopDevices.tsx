import { devicesQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopDevicesProps = {
  className?: string
}

const deviceIcons: Record<string, string> = {
  desktop: 'desktop.svg',
  laptop: 'laptop.svg',
  mobile: 'mobile.svg',
  tablet: 'tablet.svg',
}

export const TopDevices = ({ className }: TopDevicesProps) => {
  const { data } = useRangeData(devicesQueryOptions)
  return (
    <Card className={className} title="Devices">
      {data?.map((device) => (
        <DataRow
          icon={deviceIcons[device.Title.toLowerCase()] || ''}
          key={device.Title}
          percent={device.Percent}
          title={device.Title}
          value={device.Count.toString()}
          variant="short"
        />
      ))}
    </Card>
  )
}
