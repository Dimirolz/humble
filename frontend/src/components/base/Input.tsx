import { Input as BaseInput } from '@base-ui-components/react/input';
import { cn } from '../../utils';

interface InputProps extends BaseInput.Props {}

export default function Input({ className, ...rest }: InputProps) {
  return (
    <BaseInput
      className={cn(
        'bg-primary w-full text-[20px] font-normal placeholder:text-tertiaryLight p-[14px] rounded-md',
        className,
      )}
      {...rest}
    />
  );
}
