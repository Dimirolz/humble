import { useState } from 'react';
import Input, { InputProps } from './Input';
import EyeIcon from '../../assets/eye.svg?react';
import { cn } from '../../utils';

export const PasswordInput = ({ ...rest }: InputProps) => {
  const [isVisiblePassword, setIsVisiblePassword] = useState(false);
  const toggleIsVisiblePassword = () => {
    setIsVisiblePassword(!isVisiblePassword);
  };

  const eyeButton = (
    <button
      type="button"
      className={cn(
        'absolute right-[14px] top-1/2 -translate-y-1/2 text-tertiaryLight',
        { 'text-textColor': isVisiblePassword },
      )}
      onClick={toggleIsVisiblePassword}
    >
      <EyeIcon />
    </button>
  );

  return (
    <Input
      {...rest}
      className="pr-[44px]"
      type={isVisiblePassword ? 'text' : 'password'}
      rightSlot={eyeButton}
    />
  );
};
