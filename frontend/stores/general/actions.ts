import type { Store } from 'pinia'
import type { Actions, Getters, State } from '~/stores/general/typesStore'
import type { NAME_STORE } from '~/stores/general/constants'
import type { DataList } from '~/stores/general/interfaces'

const actions: Actions = {
	increment(this: Store<typeof NAME_STORE, State, Getters, Actions>) {
		this.count++
	},
	async fetchTopStats(this: Store<typeof NAME_STORE, State, Getters, Actions>): Promise<void> {
		try {
			await new Promise(resolve => setTimeout(resolve, 1000))
			this.topStats = (await import('~/mocks/top_stats.json')).default

			if (!this.selectedTopStats) this.selectTopStats(Object.keys(this.topStats?.top_stats)?.[0] || '')
		}
		catch (e) {
			console.error('error in fetch topStats', e)
		}
	},
	async fetchDataDashboard(this: Store<typeof NAME_STORE, State, Getters, Actions>, path: string, delay: number): Promise<DataList[]> {
		if (!path) return []

		try {
			const module = (await import(`~/mocks/dashboards/${path}.json`))?.default || []
			await new Promise(resolve => setTimeout(resolve, delay))
			return module
		}
		catch (e) {
			return []
		}
	},
	selectTopStats(this: Store<typeof NAME_STORE, State, Getters, Actions>, key: string): void {
		this.selectedTopStats = key
	},
	forceUpdateData(this: Store<typeof NAME_STORE, State, Getters, Actions>): void {
		this.saltForUpdateData = Math.random()
	},
}

export default actions
