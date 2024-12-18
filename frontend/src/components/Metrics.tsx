import { cn } from "../utils";
import { Metric } from "./base/Metric";
import EyeIcon from '../assets/eyeSmall.svg?react';
import ReflectIcon from '../assets/reflect.svg?react';
import TimeIcon from '../assets/timeQuarter.svg?react';
import EngagementIcon from '../assets/engagement.svg?react';
import UserIcon from '../assets/user.svg?react';
import { TopStat } from "../api/dashboard";
import { ReactNode } from "react";
import millify from "millify";

type MetricsProps = {
  className?: string
  metrics: TopStat[]
}

const getMetricIcon = (metricName: TopStat['graph_metric']) => {
  const icons: Record<TopStat['graph_metric'], ReactNode> = {
    'pageviews': <EyeIcon />,
    'visitors': <UserIcon />,
    'views_per_visit': <ReflectIcon />,
    'visit_duration': <TimeIcon />,
    'engagement_rate': <EngagementIcon />
  }

  return icons[metricName]
}

const formatTime = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  const formatStr = (num: number) => num < 10 ? `0${num}` : num.toString()
  return formatStr(minutes) + ":" + formatStr(remainingSeconds)
}

const formatMetricValue = (metric: TopStat) =>
  metric.graph_metric === 'visit_duration' ? formatTime(metric.value) : millify(metric.value).replace(',', '.')

export const Metrics = ({ className, metrics }: MetricsProps) => {
  return (
    <section className={cn("flex rounded-3xl overflow-hidden gap-1", className)}>
      {metrics.map((metric) => <Metric
        change={metric.change.toString()}
        value={formatMetricValue(metric)}
        label={metric.name}
        key={metric.graph_metric}
        icon={getMetricIcon(metric.graph_metric)}
        hasNegativeChange={metric.change <= 0}
      />)}
    </section>
  );
};
