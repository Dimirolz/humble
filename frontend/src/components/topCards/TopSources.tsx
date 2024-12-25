import { sourcesQueryOptions } from '../../api/dashboard';
import { useRangeData } from '../../hooks/useRangeData';
import { calculatePercentages } from '../../utils';
import { Card } from '../base/Card';
import { DataRow } from '../base/DataRow';

type TopSourcesProps = {
  className?: string;
};

const sourceTitles: Record<string, string> = {
  'google.com': 'Google',
  'bing.com': 'Bing',
  'duckduckgo.com': 'DuckDuckGo',
  'github.com': 'GitHub',
  'twitter.com': 'Twitter',
  'facebook.com': 'Facebook',
  'linkedin.com': 'LinkedIn',
  'chatgpt.com': 'ChatGPT',
  'chat.openai.com': 'ChatGPT',
  'reddit.com': 'Reddit',
  'youtube.com': 'YouTube',
  'instagram.com': 'Instagram',
  'medium.com': 'Medium',
  'dev.to': 'Dev.to',
  'producthunt.com': 'Product Hunt',
  'hackernews.com': 'Hacker News',
  'news.ycombinator.com': 'Y Combinator',
  't.co': 'Twitter',
  'x.com': 'Twitter',
};

// TODO: we should fetch these icons from sources itself
const sourceIcons: Record<string, string> = {
  '': 'link.svg',
  'google.com': 'google.png',
  'bing.com': 'bing.png',
  'duckduckgo.com': 'duckduckgo.png',
  'github.com': 'github.png',
  'chatgpt.com': 'chatgpt.png',
  'chat.openai.com': 'chatgpt.png',
  'reddit.com': 'reddit.png',
  'youtube.com': 'youtube.png',
  'instagram.com': 'instagram.png',
  'medium.com': 'medium.png',
  'dev.to': 'devto.png',
  'producthunt.com': 'producthunt.png',
  'hackernews.com': 'hackernews.png',
  'linkedin.com': 'linkedin.png',
  'news.ycombinator.com': 'hackernews.png',
  't.co': 'twitter.png',
  'x.com': 'twitter.png',
};


export const TopSources = ({ className }: TopSourcesProps) => {
  const { data } = useRangeData(sourcesQueryOptions);
  const sourcesData = calculatePercentages(data);
  return (
    <Card className={className} title="Sources">
      {sourcesData?.map((source) => (
        <DataRow
          hasBgAccent3Color
          key={source.Title}
          icon={sourceIcons[source.Title.toLowerCase()] || ''}
          title={source.Title === '' ? 'Direct / None' : sourceTitles[source.Title.toLowerCase()] || source.Title}
          value={source.Count.toString()}
          percent={source.Percent}
        />
      ))}
    </Card>
  );
};
