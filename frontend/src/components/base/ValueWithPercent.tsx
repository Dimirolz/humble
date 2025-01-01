import { formatTime } from '@/components/Metrics'
import { cn } from '@/utils/utils'

export const ValueWithPercent = ({
  className,
  isShort,
  isTime,
  percent,
  value,
  valueFormatter,
}: {
  value: string
  isTime?: boolean
  isShort?: boolean
  percent?: number
  className?: string
  valueFormatter?: (value: string) => string
}) => {
  const formatter = Intl.NumberFormat('en', {
    maximumFractionDigits: 1,
    minimumFractionDigits: 1,
    notation: 'compact',
  })

  const formatValue = (val: string) => {
    if (isTime) return formatTime(Number(val))
    if (valueFormatter) return valueFormatter(val)
    
    const numValue = Number(val)
    if (numValue > 999) return formatter.format(numValue)
    return val
  }

  return (
    <div className={cn('flex gap-2 items-center', className)}>
      <span
        className={cn(
          'text-right tp-medium group-hover:text-accent transition-all group-hover:-translate-x-1',
          { 'tp-16-normal': isShort }
        )}
      >
        {formatValue(value)}
      </span>
      {percent && (
        <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded bg-black33 group-hover:bg-tertiaryLight transition-all">
          <span className="tp-small">{Math.floor(percent)}%</span>
        </div>
      )}
    </div>
  )
}
