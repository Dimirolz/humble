export interface Dashboards {
	'Locations': {
		selectedData: string
		dataList: {
			Countries: string
			Cities: string
		}
		time: number
	}
	'Top sources': {
		selectedData: string
		dataList: {
			'All': string
			'UTM Term': string
			'UTM Source': string
			'UTM Content': string
			'UTM Medium': string
			'UTM Campaign': string
		}
		time: number
	}
	'Top pages': {
		selectedData: string
		dataList: {
			'Pages': string
			'Exit pages': string
			'Entry pages': string
		}
		time: number
	}
	'Goal conversions': {
		selectedData: string
		dataList: {
			Goals: string
		}
		time: number
	}
	'Devices': {
		selectedData: string
		dataList: {
			OS: string
			Platform: string
			Browser: string
		}
		time: number }
}

export const dashboardsData: Dashboards = {
	'Top pages': {
		dataList: {
			'Pages': 'pages',
			'Entry pages': 'entry_pages',
			'Exit pages': 'exit_pages'
		},
		selectedData: 'pages',
		time: 1000
	},
	'Locations': {
		dataList: {
			Countries: 'countries',
			Cities: 'cities'
		},
		selectedData: 'countries',
		time: 2000
	},
	'Devices': {
		dataList: {
			Browser: 'browser',
			OS: 'os',
			Platform: 'platform'
		},
		selectedData: 'browser',
		time: 5000
	},
	'Goal conversions': {
		dataList: {
			Goals: 'goals'
		},
		selectedData: 'goals',
		time: 2000
	},
	'Top sources': {
		dataList: {
			'All': 'all',
			'UTM Medium': 'utm_medium',
			'UTM Source': 'utm_source',
			'UTM Campaign': 'utm_campaign',
			'UTM Content': 'utm_content',
			'UTM Term': 'utm_term'
		},
		selectedData: 'all',
		time: 4000
	}
}
