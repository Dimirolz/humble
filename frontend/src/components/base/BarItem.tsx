import { cn } from "../../utils"

export const BarItem = ({ percent, icon, isFlagIcon, isShort, title, isLong, hasBgAccent3Color }: { icon?: string, isFlagIcon?: boolean, title: string, hasBgAccent3Color?: boolean, isShort?: boolean, isLong?: boolean, percent?: number }) => {
    return (
        <div className="flex-1 relative flex items-center">
            <div className={cn("pl-3 transition-all group-hover:translate-x-1 flex items-center gap-2", { "pl-0": isShort })}>
                {icon && <img src={icon} className={cn("w-5 h-5", { "w-7": isFlagIcon, 'w-[24px] h-[24px]': isShort })} />}
                <span className="z-2">
                    {title}
                </span>
            </div>
            {isLong && <div className={cn("top-0 h-full rounded-[8px] bg-[#0BAFE2] opacity-10 group-hover:opacity-30 absolute", { "bg-[#9596FF]": hasBgAccent3Color })} style={{ width: `${percent}%` }} />}
        </div>
    )
}