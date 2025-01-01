import { BarItem } from '@/components/base/BarItem'
import { ValueWithPercent } from '@/components/base/ValueWithPercent'

export const DataRow = ({
  hasBgAccent3Color,
  icon,
  isFlagIcon,
  percent,
  title,
  value,
  valueFormatter,
  variant = 'long',
}: {
  hasBgAccent3Color?: boolean
  isFlagIcon?: boolean
  title: string
  icon?: string
  value: string
  percent?: number
  variant?: 'short' | 'long'
  valueFormatter?: (value: string) => string
}) => {
  const isLong = variant === 'long'
  const isShort = variant === 'short'
  return (
    <div className="flex group min-h-[34px]">
      <BarItem
        hasBgAccent3Color={hasBgAccent3Color}
        icon={icon}
        isFlagIcon={isFlagIcon}
        isLong={isLong}
        isShort={isShort}
        percent={percent}
        title={title}
      />
      <ValueWithPercent
        isShort={isShort}
        percent={percent}
        value={value}
        valueFormatter={valueFormatter}
      />
    </div>
  )
}
