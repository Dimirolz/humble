import { cn } from '@/utils'
// import { Flag32 as Flag } from 'react-world-flags';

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
        {/* TODO: find good flag approach. currently it's +2mb to bundle */}
        {/* {isFlagIcon && (
          <Flag
            code={getCode(
              title === 'United Kingdom'
                ? 'United Kingdom of Great Britain and Northern Ireland'
                : title,
            )}
            fallback={<></>}
            className="w-7 h-5"
          />
        )} */}
        <span className="z-2">{title}</span>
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
