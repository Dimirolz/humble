export interface Total {
  from: string
  interval: string
  to: string
  sample_percent: number
  imports_exist: boolean
  with_imported: boolean
  top_stats: TopStat[]
  comparing_from: string
  comparing_to: string
}

interface TopStat {
  name: string
  value: number
  change: number
  graph_metric: string
  comparison_value: number
}

export interface MainGraph {
  interval: string
  labels: string[]
  metric: string
  comparison_labels: string[] | null
  comparison_plot: number[] | null
  full_intervals: any[] | null
  imports_exist: boolean
  plot: number[]
  present_index: number
  with_imported: boolean
}