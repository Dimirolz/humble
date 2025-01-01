import { browsersQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopBrowsersProps = {
  className?: string
}

const browserIcons: Record<string, string> = {
  chrome: 'chrome.svg',
  firefox: 'firefox.svg',
  opera: 'opera.svg',
  safari: 'safari.svg',
  tor: 'tor.svg',
}

export const TopBrowsers = ({ className }: TopBrowsersProps) => {
  const { data } = useRangeData(browsersQueryOptions)
  return (
    <Card className={className} title="Browsers">
      {data?.map((browser) => (
        <DataRow
          icon={browserIcons[browser.Title.toLowerCase()] || ''}
          key={browser.Title}
          percent={browser.Percent}
          title={browser.Title}
          value={browser.Count.toString()}
          variant="short"
        />
      ))}
    </Card>
  )
}
