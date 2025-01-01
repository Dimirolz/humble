import { ReactNode } from 'react'

import { cn } from '@/utils/utils'

export const MetricVariant = {
  NEGATIVE: 'negative',
  NEUTRAL: 'neutral',
  POSITIVE: 'positive',
} as const

export type MetricVariant = (typeof MetricVariant)[keyof typeof MetricVariant]

type MetricProps = {
  icon: ReactNode
  label: string
  value: string
  variant: MetricVariant
  change: string
  className?: string
}

const variantStyles = {
  [MetricVariant.POSITIVE]: 'text-green bg-greenBg',
  [MetricVariant.NEGATIVE]: 'text-red bg-redBg',
  [MetricVariant.NEUTRAL]: 'text-textDark bg-tertiaryDark',
}

export const Metric = ({
  change,
  className,
  icon,
  label,
  value,
  variant,
}: MetricProps) => {
  const plusSign = variant === MetricVariant.POSITIVE ? '+' : ''
  return (
    <div
      className={cn(
        'flex bg-primary p-3 flex-1 items-center justify-center',
        className
      )}
    >
      <div className="flex flex-col gap-1">
        <div className="flex gap-2 items-center">
          <div className="flex-shrink-0">{icon}</div>
          <span className="text-[22px] font-medium">{value}</span>
          <div
            className={cn(
              'leading-none p-[6px] rounded font-semibold',
              variantStyles[variant]
            )}
          >
            {plusSign}
            {change}
          </div>
        </div>
        <span className="tp-normal">{label}</span>
      </div>
    </div>
  )
}
