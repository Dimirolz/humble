import { cn } from '../../utils';
import { formatTime } from '../Metrics';

export const ValueWithPercent = ({
  value,
  isShort,
  percent,
  isTime,
  className,
  valueFormatter,
}: {
  value: string;
  isTime?: boolean;
  isShort?: boolean;
  percent?: number;
  className?: string;
  valueFormatter?: (value: string) => string;
}) => {
  const formatter = Intl.NumberFormat('en', {
    notation: 'compact',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return (
    <div className={cn('flex gap-2 items-center', className)}>
      <span
        className={cn(
          'text-right tp-medium group-hover:text-accent transition-all group-hover:-translate-x-1',
          { 'tp-16-normal': isShort },
        )}
      >
        {isTime
          ? formatTime(Number(value))
          : valueFormatter
            ? valueFormatter(value)
            : formatter.format(Number(value))}
      </span>
      {percent && (
        <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded bg-black33 group-hover:bg-tertiaryLight transition-all">
          <span className="tp-small">{Math.floor(percent)}%</span>
        </div>
      )}
    </div>
  );
};
