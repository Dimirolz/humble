import { cn } from "../../utils";

export const ValueWithPercent = ({ value, isShort, percent, className }: { value: string, isShort?: boolean, percent?: number, className?: string }) => (
    <div className={cn("flex gap-2 items-center", className)}>
        <span className={cn("text-right tp-medium group-hover:text-accent transition-all group-hover:-translate-x-1", { "tp-16-normal": isShort })}>{value}</span>
        {percent && <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded bg-black33 group-hover:bg-tertiaryLigh transition-all">
            <span className="tp-small">{percent}%</span>
        </div>}
    </div>
)
