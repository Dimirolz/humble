import { ReactNode } from "react";
import { cn } from "../../utils";

type MetricProps = {
    icon: ReactNode;
    label: string;
    value: string;
    change: string;
    isChangeNegative?: boolean;
}

export const Metric = ({
    icon,
    label,
    value,
    change,
    isChangeNegative,
}: MetricProps) => {
    return (
        <div
            className={cn('flex bg-primary p-3 flex-1 items-center justify-center')}
        >
            <div className="flex flex-col gap-1">
                <div className="flex gap-2 items-center">
                    <div>{icon}</div>
                    <span className="text-[22px] font-medium">{value}</span>
                    <div
                        className={cn(
                            'text-green bg-greenBg leading-none p-[6px] rounded font-semibold',
                            {
                                'text-red bg-redBg': isChangeNegative,
                            },
                        )}
                    >
                        {change}
                    </div>
                </div>
                <span className="leading-none text-[14px]">{label}</span>
            </div>
        </div>
    );
};