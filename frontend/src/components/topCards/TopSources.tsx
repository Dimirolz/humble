import { sourcesQueryOptions } from '@/api/dashboard'
import { Card } from '@/components/base/Card'
import { DataRow } from '@/components/base/DataRow'
import { useRangeData } from '@/hooks/useRangeData'

type TopSourcesProps = {
  className?: string
}

const sourceTitles: Record<string, string> = {
  'bing.com': 'Bing',
  'chat.openai.com': 'ChatGPT',
  'chatgpt.com': 'ChatGPT',
  'dev.to': 'Dev.to',
  'duckduckgo.com': 'DuckDuckGo',
  'facebook.com': 'Facebook',
  'github.com': 'GitHub',
  'google.com': 'Google',
  'hackernews.com': 'Hacker News',
  'instagram.com': 'Instagram',
  'linkedin.com': 'LinkedIn',
  'medium.com': 'Medium',
  'news.ycombinator.com': 'Y Combinator',
  'producthunt.com': 'Product Hunt',
  'reddit.com': 'Reddit',
  't.co': 'Twitter',
  'twitter.com': 'Twitter',
  'x.com': 'Twitter',
  'youtube.com': 'YouTube',
}

// TODO: we should fetch these icons from sources itself
const sourceIcons: Record<string, string> = {
  '': 'link.svg',
  'bing.com': 'bing.png',
  'chat.openai.com': 'chatgpt.png',
  'chatgpt.com': 'chatgpt.png',
  'dev.to': 'devto.png',
  'duckduckgo.com': 'duckduckgo.png',
  'github.com': 'github.png',
  'google.com': 'google.png',
  'hackernews.com': 'hackernews.png',
  'instagram.com': 'instagram.png',
  'linkedin.com': 'linkedin.png',
  'medium.com': 'medium.png',
  'news.ycombinator.com': 'hackernews.png',
  'producthunt.com': 'producthunt.png',
  'reddit.com': 'reddit.png',
  't.co': 'twitter.png',
  'x.com': 'twitter.png',
  'youtube.com': 'youtube.png',
}

export const TopSources = ({ className }: TopSourcesProps) => {
  const { data } = useRangeData(sourcesQueryOptions)
  return (
    <Card className={className} title="Sources">
      {data?.map((source) => (
        <DataRow
          hasBgAccent3Color
          icon={sourceIcons[source.Title.toLowerCase()] || ''}
          key={source.Title}
          percent={source.Percent}
          title={
            source.Title === ''
              ? 'Direct / None'
              : sourceTitles[source.Title.toLowerCase()] || source.Title
          }
          value={source.Count.toString()}
        />
      ))}
    </Card>
  )
}
