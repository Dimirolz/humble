import { ReactNode } from "react"
import { cn } from "../../utils"
import { ShowMoreButton } from "./ShowMoreButton"

type CardProps = { className?: string, title: string, children?: ReactNode }

export const Card = ({ className, title, children }: CardProps) => {
  return (
    <section className={cn("rounded-[24px] flex flex-col flex-1 bg-[#252629] p-[24px]", className)}>
      <div className="flex justify-between">
        <h3 className="font-medium text-[18px] leading-none">{title}</h3>
        <span className="text-[14px] leading-none">visitors</span>
      </div>
      <div className="flex flex-col flex-1 gap-2 mb-4 mt-7">
        {children}
      </div>
      <div className="flex w-full justify-end">
        <ShowMoreButton />
      </div>
    </section>
  )
}