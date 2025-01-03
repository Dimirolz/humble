import { useState } from 'react'

import EyeIcon from '@/assets/eye.svg?react'
import Input, { InputProps } from '@/components/base/Input'
import { cn } from '@/utils/utils'

export const PasswordInput = ({ ...rest }: InputProps) => {
  const [isVisiblePassword, setIsVisiblePassword] = useState(false)
  const toggleIsVisiblePassword = () => {
    setIsVisiblePassword(!isVisiblePassword)
  }

  const eyeButton = (
    <button
      className={cn(
        'absolute right-[14px] top-1/2 -translate-y-1/2 text-tertiaryLight',
        { 'text-textColor': isVisiblePassword }
      )}
      onClick={toggleIsVisiblePassword}
      tabIndex={-1}
      type="button"
    >
      <EyeIcon />
    </button>
  )

  return (
    <Input
      {...rest}
      className="pr-[44px]"
      rightSlot={eyeButton}
      type={isVisiblePassword ? 'text' : 'password'}
    />
  )
}
