import type { Store } from 'pinia'
import axios from 'axios'
import type { Actions, Getters, State } from '~/stores/general/typesStore'
import type { NAME_STORE } from '~/stores/general/constants'
import type { DataList } from '~/stores/general/interfaces'

const actions: Actions = {
	increment(this: Store<typeof NAME_STORE, State, Getters, Actions>) {
		this.count++
	},
	async fetchTopStats(this: Store<typeof NAME_STORE, State, Getters, Actions>): Promise<void> {
		try {
			// TODO: url in ENV
			const { data } = await axios.get(`https://humble.fly.dev/api/top-stats?from=${this.periodData.from}&to=${this.periodData.to}`)
			// await new Promise(resolve => setTimeout(resolve, 1000))
			this.topStats = data

			if (!this.selectedTopStats) {
				const topStatsKeys = this.topStats && this.topStats.top_stats ? Object.keys(this.topStats.top_stats) : []
				this.selectTopStats(topStatsKeys[0] || '')
			}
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
	selectPeriod(this: Store<typeof NAME_STORE, State, Getters, Actions>, { from, to, id, label }: { from: string, to: string, id: string, label: string }): void {
		this.periodData = { from, to, id, label }
	},
	selectDashboardPath(this: Store<typeof NAME_STORE, State, Getters, Actions>, key: string, path: string): void {
		// @ts-expect-error TS2345: some text
		this.dashboards[key].selectedData = path
	},
	forceUpdateData(this: Store<typeof NAME_STORE, State, Getters, Actions>): void {
		this.saltForUpdateData = Math.random()
	}
}

export default actions
