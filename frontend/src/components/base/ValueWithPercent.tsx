import { cn } from "../../utils";

export const ValueWithPercent = ({ value, isShort, percent, className }: { value: string, isShort?: boolean, percent?: number, className?: string }) => (
    <div className={cn("flex gap-2 items-center transition-all", className)}>
        <span className={cn("text-right text-[18px] font-medium group-hover:text-[#4CC9F0] transition-all group-hover:-translate-x-1", { "text-[16px]": isShort })}>{value}</span>
        {percent && <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded-[4px] bg-[#3C3C3C] group-hover:bg-[#464646] transition-all">
            <span className="text-[10px]">{percent}%</span>
        </div>}
    </div>
)
