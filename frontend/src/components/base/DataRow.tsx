import { BarItem } from './BarItem';
import { ValueWithPercent } from './ValueWithPercent';

export const DataRow = ({
  title,
  isFlagIcon,
  icon,
  percent,
  value,
  variant = 'long',
  hasBgAccent3Color,
  valueFormatter,
}: {
  hasBgAccent3Color?: boolean;
  isFlagIcon?: boolean;
  title: string;
  icon?: string;
  value: string;
  percent?: number;
  variant?: 'short' | 'long';
  valueFormatter?: (value: string) => string;
}) => {
  const isLong = variant === 'long';
  const isShort = variant === 'short';
  return (
    <div className="flex group min-h-[34px]">
      <BarItem
        title={title}
        isFlagIcon={isFlagIcon}
        isShort={isShort}
        isLong={isLong}
        hasBgAccent3Color={hasBgAccent3Color}
        percent={percent}
        icon={icon}
      />
      <ValueWithPercent
        value={value}
        percent={percent}
        isShort={isShort}
        valueFormatter={valueFormatter}
      />
    </div>
  );
};
