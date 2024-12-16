import { ReactNode } from "react";
import { cn } from "../../utils";

type ButtonProps = {
    className?: string;
    active?: boolean;
    children?: ReactNode;
}

export const Button = ({
    className,
    active,
    children,
}: ButtonProps) => {
    return (
        <button
            className={cn(
                'flex items-center bg-[rgba(58,61,64,0.80)] justify-center gap-2 rounded-[10px] px-[20px] py-3',
                {
                    'text-[#4CC9F0] bg-[#43454A]': active,
                },
                className,
            )}
        >
            {children}
        </button>
    );
};
