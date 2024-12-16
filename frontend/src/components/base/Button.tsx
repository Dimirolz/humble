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
                'flex items-center bg-forBlurButtonsAndBlocks justify-center gap-2 rounded-[10px] px-5 py-3',
                {
                    'text-accent bg-tertiary': active,
                },
                className,
            )}
        >
            {children}
        </button>
    );
};
