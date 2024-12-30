import { Input as BaseInput } from '@base-ui-components/react/input';
import { cn } from '../../utils';
import React from 'react';

export interface InputProps extends BaseInput.Props {
  label?: string;
  error?: string;
  rightSlot?: React.ReactElement;
}

export default function Input({
  error,
  label,
  rightSlot,
  className,
  ...rest
}: InputProps) {
  const input = (
    <div className="relative">
      <BaseInput
        className={cn(
          `bg-primary w-full tp-medium text-textColor
           placeholder:text-tertiaryLight p-[14px] py-[12.5px] leading-none rounded-md
           focus:outline-none focus:ring-2 focus:ring-textColor/10`,

          className,
        )}
        {...rest}
      />
      {rightSlot}
    </div>
  );

  return (
    <div className="flex flex-col">
      {label ? (
        <label className="flex flex-col gap-2">
          <span className="text-textColor tp-semibold">{label}</span>
          {input}
        </label>
      ) : (
        input
      )}
      {error && <span className="text-red text-sm mt-1">{error}</span>}
    </div>
  );
}
