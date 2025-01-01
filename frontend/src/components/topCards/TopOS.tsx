import { operatingSystemsQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopOSProps = {
  className?: string
}

const osIcons: Record<string, string> = {
  android: 'android.svg',
  ios: 'ios.svg',
  linux: 'linux.png',
  macos: 'macos.svg',
  windows: 'windows.svg',
}

export const TopOS = ({ className }: TopOSProps) => {
  const { data } = useRangeData(operatingSystemsQueryOptions)
  return (
    <Card className={className} title="OS">
      {data?.map((os) => (
        <DataRow
          icon={osIcons[os.Title.toLowerCase()] || ''}
          key={os.Title}
          percent={os.Percent}
          title={os.Title}
          value={os.Count.toString()}
          variant="short"
        />
      ))}
    </Card>
  )
}
