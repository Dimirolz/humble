import { ReactNode } from "react";
import { cn } from "../../utils";

type MetricProps = {
    icon: ReactNode;
    label: string;
    value: string;
    change: string;
    changeValue: number;
}

export const Metric = ({
    icon,
    label,
    value,
    change,
    changeValue,
}: MetricProps) => {
    const roundedChangeValue = Number(changeValue.toFixed(1))
    const variant = roundedChangeValue < 0 ? 'negative' : roundedChangeValue === 0 ? 'neutral' : 'positive';
    const sign = roundedChangeValue <= 0 ? '' : '+';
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
                            'leading-none p-[6px] rounded font-semibold',
                            {
                                'text-red bg-redBg': variant === 'negative',
                                'text-textDark bg-tertiaryDark': variant === 'neutral',
                                'text-green bg-greenBg': variant === 'positive',
                            },
                        )}
                    >
                        {sign}
                        {roundedChangeValue === 0 ? '0.0': change}
                    </div>
                </div>
                <span className="tp-normal">{label}</span>
            </div>
        </div>
    );
};