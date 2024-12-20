import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import { AnalyticsCount } from "../api/dashboard";

export const cn = (...args: ClassValue[]) => {
	return twMerge(clsx(...args))
}

export function exhaustiveCheck(x: never): never {
  throw new Error(`Unhandled case: ${x}`);
}

// TODO: move to backend and get percentages from all events
export const calculatePercentages = (sources?: AnalyticsCount[]) => {
  if (!sources) return [];
  const total = sources.reduce((acc, curr) => acc + curr.Count, 0);
  return sources.map((source) => ({
    ...source,
    Percent: parseInt(((source.Count / total) * 100).toFixed(2)),
  }));
};