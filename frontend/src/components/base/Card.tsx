import { ReactNode } from 'react'

import { ShowMoreButton } from '@/components/base/ShowMoreButton'
import { cn } from '@/utils/utils'

type CardProps = { className?: string; title: string; children?: ReactNode }

export const Card = ({ children, className, title }: CardProps) => {
  return (
    <section
      className={cn(
        'rounded-3xl flex flex-col flex-1 bg-primary p-6',
        className
      )}
    >
      <div className="flex justify-between items-center">
        <h3 className="tp-medium">{title}</h3>
        <span className="tp-normal">visitors</span>
      </div>
      <div className="flex flex-col flex-1 gap-2 mb-4 mt-7">{children}</div>
      {/* TODO: create modal with more info */}
      <div className="flex w-full justify-end">
        <ShowMoreButton />
      </div>
    </section>
  )
}
