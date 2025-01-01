import { ReactNode } from 'react'

import { TopStat } from '@/api/dashboard'
import EngagementIcon from '@/assets/engagement.svg?react'
import EyeIcon from '@/assets/eyeSmall.svg?react'
import ReflectIcon from '@/assets/reflect.svg?react'
import TimeIcon from '@/assets/timeQuarter.svg?react'
import UserIcon from '@/assets/user.svg?react'
import { Metric } from '@/components/base/Metric'
import { cn, formatTime } from '@/utils/utils'

export const MetricType = {
  ENGAGEMENT_RATE: 'engagement_rate',
  PAGEVIEWS: 'pageviews',
  VIEWS_PER_VISIT: 'views_per_visit',
  VISIT_DURATION: 'visit_duration',
  VISITORS: 'visitors',
} as const

export type MetricTypeKey = keyof typeof MetricType
export type MetricTypeValue = (typeof MetricType)[MetricTypeKey]

type MetricConfig = {
  icon: ReactNode
  formatValue: (value: number) => string
  order: number
}

const metricConfigs: Record<MetricTypeValue, MetricConfig> = {
  [MetricType.PAGEVIEWS]: {
    formatValue: formatCompactNumber,
    icon: <EyeIcon />,
    order: 0,
  },
  [MetricType.VISITORS]: {
    formatValue: formatCompactNumber,
    icon: <UserIcon />,
    order: 1,
  },
  [MetricType.VIEWS_PER_VISIT]: {
    formatValue: (value) => formatCompactNumber(value, { formatLimit: 0 }),
    icon: <ReflectIcon />,
    order: 2,
  },
  [MetricType.VISIT_DURATION]: {
    formatValue: formatTime,
    icon: <TimeIcon />,
    order: 3,
  },
  [MetricType.ENGAGEMENT_RATE]: {
    formatValue: (value) =>
      `${formatCompactNumber(value, { formatLimit: 0 })}%`,
    icon: <EngagementIcon />,
    order: 4,
  },
}

type MetricsProps = {
  className?: string
  metrics: TopStat[]
}

export const Metrics = ({ className, metrics }: MetricsProps) => {
  const sortedMetrics = metrics.sort(
    (a, b) =>
      metricConfigs[a.graph_metric].order - metricConfigs[b.graph_metric].order
  )

  return (
    <section
      className={cn('flex rounded-3xl overflow-hidden gap-1', className)}
    >
      {sortedMetrics.map((metric) => {
        const config = metricConfigs[metric.graph_metric]
        return (
          <Metric
            change={config.formatValue(metric.change)}
            icon={config.icon}
            key={metric.graph_metric}
            label={metric.name}
            value={config.formatValue(metric.value)}
            variant={getMetricVariant(metric.change)}
          />
        )
      })}
    </section>
  )
}

function getMetricVariant(change: number) {
  return change > 0 ? 'positive' : change < 0 ? 'negative' : 'neutral'
}

type FormatCompactNumberOptions = {
  formatLimit?: number
  fractionDigits?: number
  zeroValue?: string
}

function formatCompactNumber(
  value: number,
  {
    formatLimit = 1000,
    fractionDigits = 1,
    zeroValue = '0',
  }: FormatCompactNumberOptions = {}
): string {
  const formatter = Intl.NumberFormat('en', {
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: fractionDigits,
    notation: 'compact',
  })

  return Math.abs(value) >= formatLimit
    ? formatter.format(value)
    : value === 0
      ? zeroValue
      : (Math.floor(value * 100) / 100).toString()
}
