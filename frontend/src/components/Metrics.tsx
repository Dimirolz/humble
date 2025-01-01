import { ReactNode } from 'react'

import { TopStat } from '@/api/dashboard'
import EngagementIcon from '@/assets/engagement.svg?react'
import EyeIcon from '@/assets/eyeSmall.svg?react'
import ReflectIcon from '@/assets/reflect.svg?react'
import TimeIcon from '@/assets/timeQuarter.svg?react'
import UserIcon from '@/assets/user.svg?react'
import { Metric } from '@/components/base/Metric'
import { cn } from '@/utils/utils'

type MetricsProps = {
  className?: string
  metrics: TopStat[]
}

const metricOrder = [
  'pageviews',
  'visitors',
  'views_per_visit',
  'visit_duration',
  'engagement_rate',
]

const sortMetrics = (metrics: TopStat[]) => {
  return metrics.sort((a, b) => {
    return (
      metricOrder.indexOf(a.graph_metric) - metricOrder.indexOf(b.graph_metric)
    )
  })
}

export const Metrics = ({ className, metrics }: MetricsProps) => {
  const sortedMetrics = sortMetrics(metrics)
  return (
    <section
      className={cn('flex rounded-3xl overflow-hidden gap-1', className)}
    >
      {sortedMetrics.map((metric) => (
        <Metric
          change={formatMetricValue(metric.graph_metric, metric.change)}
          changeValue={metric.change}
          icon={getMetricIcon(metric.graph_metric)}
          key={metric.graph_metric}
          label={metric.name}
          value={formatMetricValue(metric.graph_metric, metric.value)}
        />
      ))}
    </section>
  )
}

const getMetricIcon = (metricName: TopStat['graph_metric']) => {
  const icons: Record<TopStat['graph_metric'], ReactNode> = {
    engagement_rate: <EngagementIcon />,
    pageviews: <EyeIcon />,
    views_per_visit: <ReflectIcon />,
    visit_duration: <TimeIcon />,
    visitors: <UserIcon />,
  }

  return icons[metricName]
}

export const formatTime = (seconds: number) => {
  seconds = Math.floor(seconds)
  const isNegative = seconds <= 0
  const absSeconds = Math.abs(seconds)
  const minutes = Math.floor(absSeconds / 60)
  const remainingSeconds = absSeconds % 60

  const formatStr = (num: number) => (num < 10 ? `0${num}` : num.toString())
  return `${isNegative ? '-' : ''}${formatStr(minutes)}:${formatStr(remainingSeconds)}`
}

const formatMetricValue = (
  metricName: TopStat['graph_metric'],
  value: number
) => {
  const formatter = Intl.NumberFormat('en', {
    maximumFractionDigits: 1,
    minimumFractionDigits: 1,
    notation: 'compact',
  })
  switch (metricName) {
    case 'views_per_visit':
      return formatter.format(value)
    case 'visit_duration':
      return formatTime(value)
    case 'engagement_rate':
      return `${formatter.format(value)}%`
    default:
      return Math.abs(value) > 1000
        ? formatter.format(value)
        : value === 0
          ? '0'
          : value.toString()
  }
}
