import { cn, getCountryName } from '@/utils/utils'

type BarItemProps = {
  className?: string
  icon?: string
  isFlagIcon?: boolean
  title: string
  hasBgAccent3Color?: boolean
  isShort?: boolean
  isLong?: boolean
  percent?: number
}

function Flag({ className, code }: { code: string; className?: string }) {
  return (
    <div className={cn('w-7 h-5', className)}>
      <img src={`/flags/${code.toLowerCase()}.png`} />
    </div>
  )
}

export const BarItem = ({
  className,
  hasBgAccent3Color,
  icon,
  isFlagIcon,
  isLong,
  isShort,
  percent,
  title,
}: BarItemProps) => {
  return (
    <div className={cn('flex-1 relative flex items-center', className)}>
      <div
        className={cn(
          'pl-3 transition-all group-hover:translate-x-1 flex items-center gap-2',
          { 'pl-0': isShort }
        )}
      >
        {icon && !isFlagIcon && (
          <img
            className={cn('w-5 h-5', { 'w-6 h-6': isShort, 'w-7': isFlagIcon })}
            src={`/icons/${icon}`}
          />
        )}
        {isFlagIcon && <Flag className="w-7 h-5" code={title} />}
        <span className="z-2">
          {isFlagIcon ? getCountryName(title) : title}
        </span>
      </div>
      {isLong && (
        <div
          className={cn(
            'top-0 h-full rounded-lg bg-accent opacity-10 group-hover:opacity-30 absolute',
            { 'bg-accent3': hasBgAccent3Color }
          )}
          style={{ width: `${percent}%` }}
        />
      )}
    </div>
  )
}
