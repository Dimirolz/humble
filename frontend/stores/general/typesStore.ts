import type { DataList, Total } from '~/stores/general/interfaces'

export interface State {
	topStats: Total | null
	saltForUpdateData: number
	selectedTopStats: string
	count: number
	name: string
}

export interface Getters {
	doubleCount: (state: State) => number
}

export interface Actions {
	increment: () => void
	fetchTopStats: () => Promise<void>
	forceUpdateData: () => void
	selectTopStats: (key: string) => void
	fetchDataDashboard: (path: string, delay: number) => Promise<DataList[]>
}
