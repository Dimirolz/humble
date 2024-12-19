import { cn } from '../utils';
import { Metric } from './base/Metric';
import EyeIcon from '../assets/eyeSmall.svg?react';
import ReflectIcon from '../assets/reflect.svg?react';
import TimeIcon from '../assets/timeQuarter.svg?react';
import EngagementIcon from '../assets/engagement.svg?react';
import UserIcon from '../assets/user.svg?react';
import { TopStat } from '../api/dashboard';
import { ReactNode } from 'react';

type MetricsProps = {
  className?: string;
  metrics: TopStat[];
};

export const Metrics = ({ className, metrics }: MetricsProps) => {
  return (
    <section
      className={cn('flex rounded-3xl overflow-hidden gap-1', className)}
    >
      {metrics.map((metric) => (
        <Metric
          change={metric.change.toString()}
          value={formatMetricValue(metric)}
          label={metric.name}
          key={metric.graph_metric}
          icon={getMetricIcon(metric.graph_metric)}
          hasNegativeChange={metric.change <= 0}
        />
      ))}
    </section>
  );
};


const getMetricIcon = (metricName: TopStat['graph_metric']) => {
  const icons: Record<TopStat['graph_metric'], ReactNode> = {
    pageviews: <EyeIcon />,
    visitors: <UserIcon />,
    views_per_visit: <ReflectIcon />,
    visit_duration: <TimeIcon />,
    engagement_rate: <EngagementIcon />,
  };

  return icons[metricName];
};

const formatTime = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  const formatStr = (num: number) => (num < 10 ? `0${num}` : num.toString());
  return `${formatStr(minutes)}:${formatStr(remainingSeconds)}`;
};

const formatMetricValue = (metric: TopStat) => {
  const formatter = Intl.NumberFormat('en', {
    notation: 'compact',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  switch (metric.graph_metric) {
    case 'visit_duration':
      return formatTime(metric.value);
    case 'engagement_rate':
      return `${formatter.format(metric.value)}%`;
    default:
      return formatter.format(metric.value);
  }
};
