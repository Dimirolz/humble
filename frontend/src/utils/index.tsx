import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...args: ClassValue[]) => {
	return twMerge(clsx(...args))
}

export function exhaustiveCheck(x: never): never {
  throw new Error(`Unhandled case: ${x}`);
}
