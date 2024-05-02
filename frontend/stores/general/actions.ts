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
	async fetchDashboard(this: Store<typeof NAME_STORE, State, Getters, Actions>, path: string, delay: number): Promise<DataList[]> {
		try {
			if (!path) throw new Error('path not found')

			await new Promise(resolve => setTimeout(resolve, delay))
			const module = (await import(/* @vite-ignore */ `../../mocks/dashboards/${path}.json`))?.default || []

			return module
		}
		catch (e) {
			throw new Error('error in fetch data dashboard')
		}
	},
	selectTopStats(this: Store<typeof NAME_STORE, State, Getters, Actions>, key: string): void {
		this.selectedTopStats = key
	},
	selectDashboardPath(this: Store<typeof NAME_STORE, State, Getters, Actions>, key: string, path: string): void {
		// @ts-ignore
		this.dashboards[key].selectedData = path
	},
	forceUpdateData(this: Store<typeof NAME_STORE, State, Getters, Actions>): void {
		this.saltForUpdateData = Math.random()
	}
}

export default actions
