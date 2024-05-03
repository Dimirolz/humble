<script setup lang="ts">
import useGeneralStore from '~/stores/general'

const CLASS_SHADOW = '[&:before]:absolute [&:before]:top-[50px] [&:before]:right-[10px] [&:before]:left-[16px] [&:before]:bottom-0] [&:before]:z-[-2] [&:before]:shadow-[2px_2px_20px_1px_black] [&:before]:transition-shadow] [&:before]:duration-200] [&:before]:ease-in-out] [&:before]:content-[\'\']'
const CLASS_ROTATE = 'rotate-180'
const filterLabel = ref('Filter')
const isOpenPeriod = ref(false)
const isOpenFilter = ref(false)
const generalStore = useGeneralStore()

const periodData = computed(() => {
	return generalStore.periodData
})

const calculateFromToDate = (id: string, currentDate: Date): { from: string, to: string } => {
	let fromDate = new Date(currentDate)
	let toDate = new Date(currentDate)

	switch (id) {
		case 'Today':
			// Даты уже установлены в текущую дату
			break
		case 'Yesterday':
			fromDate.setDate(fromDate.getDate() - 1)
			break
		case 'Last 7 days':
			fromDate.setDate(fromDate.getDate() - 6)
			break
		case 'Last 30 days':
			fromDate.setDate(fromDate.getDate() - 29)
			break
		case 'Month to date':
			fromDate = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1)
			break
		case 'Last month':
			fromDate = new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1)
			toDate = new Date(currentDate.getFullYear(), currentDate.getMonth(), 0)
			break
		case 'Year to date':
			fromDate = new Date(currentDate.getFullYear(), 0, 1)
			break
		case 'Last 12 month':
			fromDate.setFullYear(fromDate.getFullYear() - 1)
			fromDate.setDate(fromDate.getDate() + 1)
			break
		default:
			throw new Error('Invalid period key')
	}

	return {
		from: fromDate.toISOString().split('T')[0],
		to: toDate.toISOString().split('T')[0]
	}
}

const itemsFilter = []
const router = useRouter()
const navigateWithParams = () => {
	navigateTo({
		path: router.currentRoute.value.path,
		query: {
			from: periodData.value.from,
			to: periodData.value.to,
			id: periodData.value.id
		}
	})
}

const selectPeriod = (id: string) => {
	isOpenPeriod.value = false
	const label = dates[id].label
	const currentDate = new Date()

	try {
		const { from, to } = calculateFromToDate(label, currentDate)
		generalStore.selectPeriod({ from, to, id, label })
	}
	catch (error) {
		console.error(error)
		return
	}

	navigateWithParams()
}

const dates = {
	q: {
		label: 'Today'
	},
	w: {
		label: 'Yesterday'
	},
	e: {
		label: 'Last 7 days'
	},
	r: {
		label: 'Last 30 days'
	},
	t: {
		label: 'Month to date'
	},
	y: {
		label: 'Last month'
	},
	u: {
		label: 'Year to date'
	},
	i: {
		label: 'Last 12 month'
	}
}

onMounted(() => {
	const { id } = router.currentRoute.value.query
	if (typeof id !== 'string') {
		selectPeriod('e')
		return
	}

	selectPeriod(id)
})

const itemsPeriod = [
	[
		{
			label: 'Today',
			shortcuts: ['Q'],
			click: () => selectPeriod('q') // ?from=2024-05-03&to=2024-05-03
		},
		{
			label: 'Yesterday',
			shortcuts: ['W'],
			click: () => selectPeriod('w') // ?from=2024-05-02&to=2024-05-03
		}
	],
	[
		{
			label: 'Last 7 days',
			shortcuts: ['E'],
			click: () => selectPeriod('e') // ?from=2024-04-26&to=2024-05-03
		},
		{
			label: 'Last 30 days',
			shortcuts: ['R'],
			click: () => selectPeriod('r') // ?from=2024-04-03&to=2024-05-03
		}
	],
	[
		{
			label: 'Month to date',
			shortcuts: ['T'],
			click: () => selectPeriod('t') // ?from=2024-05-01&to=2024-05-03
		},
		{
			label: 'Last month',
			shortcuts: ['Y'],
			click: () => selectPeriod('y') // ?from=2024-04-01&to=2024-04-30
		}
	],
	[
		{
			label: 'Year to date',
			shortcuts: ['U'],
			click: () => selectPeriod('u') // ?from=2024-01-01&to=2024-05-03
		},
		{
			label: 'Last 12 month',
			shortcuts: ['I'],
			click: () => selectPeriod('i') // ?from=2023-05-04&to=2024-05-03
		}
	]
]

defineShortcuts({
	q: () => selectPeriod('q'),
	w: () => selectPeriod('w'),
	e: () => selectPeriod('e'),
	r: () => selectPeriod('r'),
	t: () => selectPeriod('t'),
	y: () => selectPeriod('y'),
	u: () => selectPeriod('u'),
	i: () => selectPeriod('i')
})

const isVisible = ref(true)

let observer: IntersectionObserver | null = new IntersectionObserver((entries) => {
	entries.forEach((entry) => {
		isVisible.value = entry.isIntersecting
	})
})

onMounted(() => {
	let el = document.getElementById('extraFilters')
	if (!el) return

	observer && observer.observe(el)
	el = null
})

const refreshData = () => {
	generalStore.forceUpdateData()
}

onBeforeUnmount(() => {
	observer && observer.disconnect()
	observer = null
})

const isDisabledArrow = (directionArrow: string) => {
	const firstEl = itemsPeriod[0]
	if (directionArrow === 'left') {
		if (periodData.value.label === firstEl[0].label) return true
	}

	if (directionArrow === 'right') {
		if (periodData.value.label === firstEl[firstEl.length - 1].label) return true
	}

	return false
}

const nextSlide = () => {
	if (isDisabledArrow('right')) return

	const firstEl = itemsPeriod[0]
	const selectedLabelIndex = firstEl.findIndex(item => item.label === periodData.value.label)
	const nextEl = firstEl[selectedLabelIndex + 1]
	selectPeriod(nextEl.label)
	// isOpenPeriod.value = false
}

const previousSlide = () => {
	if (isDisabledArrow('left')) return

	const firstEl = itemsPeriod[0]

	const selectedLabelIndex = firstEl.findIndex(item => item.label === periodData.value.label)
	const previousEl = firstEl[selectedLabelIndex - 1]
	selectPeriod(previousEl.label)
	// isOpenPeriod.value = false
}

const classElement = computed(() => {
	return {
		[CLASS_SHADOW]: !isVisible.value
	}
})
</script>

<template>
	<nav
		class="navbar sticky z-20 top-0 flex justify-between items-center px-1 h-12 bg-light-primary"
		:class="classElement"
	>
		<div class="flex gap-x-4 items-center">
			<UIcon
				name="i-jam-refresh"
				class="hover:opacity-60 transition duration-300 ease-in-out cursor-pointer"
				@click="refreshData"
			/>
			<div class="flex items-center gap-x-2">
				<UIcon name="i-heroicons-magnifying-glass" />
				<UDropdown
					v-model:open="isOpenFilter"
					:items="itemsFilter"
				>
					<button class="flex items-center gap-x-2 font-normal">
						<div>{{ filterLabel }}</div>
						<div
							class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
							:class="{ [CLASS_ROTATE]: isOpenFilter }"
						/>
					</button>
				</UDropdown>
			</div>
		</div>
		<div class="flex gap-x-4 items-center">
			<div>
				<UIcon
					name="i-heroicons-chevron-left-20-solid"
					size="2em"
					:class="{
						'opacity-30': isDisabledArrow('left'),
						'cursor-pointer': !isDisabledArrow('left')
					}"
					@click="previousSlide"
				/>
				<UIcon
					name="i-heroicons-chevron-right-20-solid"
					size="2em"
					:class="{
						'opacity-30': isDisabledArrow('right'),
						'cursor-pointer': !isDisabledArrow('right')
					}"
					@click="nextSlide"
				/>
			</div>
			<div class="flex items-center gap-x-2">
				<UIcon name="fa-solid:align-left" />
				<UDropdown
					v-model:open="isOpenPeriod"
					:items="itemsPeriod"
				>
					<button class="flex items-center gap-x-2">
						<div>{{ periodData.label }}</div>
						<div
							class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
							:class="{ [CLASS_ROTATE]: isOpenPeriod }"
						/>
					</button>
				</UDropdown>
			</div>
		</div>
	</nav>
</template>
