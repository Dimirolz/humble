import type { State } from '~/stores/general/typesStore'

const getters = {
	doubleCount: (state: State): number => state.count * 2,
	selectedDashboardPath: (state: State) => (key: string) => {
		// @ts-expect-error TS2345: some text
		return state.dashboards[key].selectedData
	}
}

export default getters
