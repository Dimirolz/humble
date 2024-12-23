import { ReactNode } from 'react';
import { cn } from '../../utils';

type ButtonProps = {
  className?: string;
  active?: boolean;
  children?: ReactNode;
} & React.ButtonHTMLAttributes<HTMLButtonElement>;

export const Button = ({
  className,
  active,
  children,
  ...rest
}: ButtonProps) => {
  return (
    <button
      className={cn(
        'flex items-center bg-forBlurButtonsAndBlocks justify-center gap-2 rounded-[10px] min-w-10 h-10',
        {
          'text-accent bg-tertiaryLight': active,
        },
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
};
