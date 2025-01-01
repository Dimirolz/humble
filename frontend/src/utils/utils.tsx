import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

import { AnalyticsCount } from '@/api/dashboard'
import countries from '@/utils/countries.json'

export const cn = (...args: ClassValue[]) => {
  return twMerge(clsx(...args))
}

export function exhaustiveCheck(x: never): never {
  throw new Error(`Unhandled case: ${x}`)
}

// TODO: move to backend and get percentages from all events
export const calculatePercentages = (sources?: AnalyticsCount[]) => {
  if (!sources) return []
  const total = sources.reduce((acc, curr) => acc + curr.Count, 0)
  return sources.map((source) => ({
    ...source,
    Percent: parseInt(((source.Count / total) * 100).toFixed(2)),
  }))
}

export const getCountryName = (code: string) => {
  return countries[code as keyof typeof countries] || 'Unknown'
}

export function formatTime(seconds: number): string {
  seconds = Math.floor(seconds)
  const isNegative = seconds < 0
  const absSeconds = Math.abs(seconds)
  const minutes = Math.floor(absSeconds / 60)
  const remainingSeconds = absSeconds % 60

  const formatStr = (num: number) => (num < 10 ? `0${num}` : num.toString())
  return `${isNegative ? '-' : ''}${formatStr(minutes)}:${formatStr(
    remainingSeconds
  )}`
}
