import type { State } from '~/stores/general/typesStore'
import { dashboardsData } from '~/stores/general/data'

const state = (): State => ({
	topStats: null,
	saltForUpdateData: 0,
	selectedTopStats: '',
	name: 'Eduardo',
	count: 0,
	dashboards: dashboardsData,
	periodData: {
		from: '',
		to: '',
		id: '',
		label: 'Period'
	}
})

export default state
