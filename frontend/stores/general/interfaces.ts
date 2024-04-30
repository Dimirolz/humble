export interface Total {
  from: string
  interval: string
  to: string
  sample_percent: number
  imports_exist: boolean
  with_imported: boolean
  labels: string[]
  top_stats: Record<string, TopStat>
  comparing_from: string
  comparing_to: string
}

export interface TopStat {
  name: string
  value: number
  change: number
  graph_metric: string
  comparison_value: number
  plot: number[]
}