import type { DataList, Total } from '~/stores/general/interfaces'
import type { Dashboards } from '~/stores/general/data'

export interface State {
	topStats: Total | null
	saltForUpdateData: number
	selectedTopStats: string
	count: number
	name: string
	dashboards: Dashboards
	periodData: PeriodData
}

interface PeriodData {
	from: string
	to: string
	id: string
	label: string
}

export interface Getters {
	doubleCount: (state: State) => number
}

export interface Actions {
	increment: () => void
	fetchTopStats: () => Promise<void>
	forceUpdateData: () => void
	selectTopStats: (key: string) => void
	selectDashboardPath: (key: string, path: string) => void
	fetchDashboard: (path: string, delay: number) => Promise<DataList[]>
	selectPeriod: ({ from, to, id, label }: { from: string, to: string, id: string, label: string }) => void
}
