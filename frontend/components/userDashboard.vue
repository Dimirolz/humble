<script setup lang="ts">
import useGeneralStore from '~/stores/general'
import type { DataList } from '~/stores/general/interfaces'

const generalStore = useGeneralStore()

interface Props {
	title?: string
	time?: number
	path?: string
	dataList?: string[]
}

const {
	title = 'default title',
	time = 0,
	path = '',
	dataList = []
} = defineProps<Props>()

const isLoading = ref(false)
const isError = ref(false)

const saltForUpdateData = computed(() => {
	return generalStore?.saltForUpdateData
})

const fetchDataDashboard = async (partPath: string): Promise<void> => {
	try {
		isLoading.value = true
		isError.value = false
		if (!path) return

		const fullPath = `${partPath}/${path}`

		const data = await generalStore.fetchDashboard(fullPath, time)
		if (!data) return

		listDataPages.value = data
	}
	catch (e) {
		isError.value = true
		listDataPages.value = []
	}
	finally {
		isLoading.value = false
	}
}

const selectedPage: Ref<number> = ref(0)

watch(selectedPage, () => {
	if (!dataList.length || !dataList[selectedPage.value]) return

	fetchDataDashboard(dataList[selectedPage.value])
}, { immediate: true })

watch(saltForUpdateData, () => {
	if (!dataList.length || !dataList[selectedPage.value]) return

	fetchDataDashboard(dataList[selectedPage.value])
})

const selectPage = (index: number) => {
	selectedPage.value = index
}

const isSelectedPage = (index: number) => {
	return selectedPage.value === index
}

onMounted(() => {
	if (!dataList?.length) return

	selectPage(0)
})

const allUsers = computed(() => {
	if (!listDataPages.value?.length) return 0

	return listDataPages.value.reduce((acc, i) => acc + i.visitors, 0)
})

const listDataPages: Ref<DataList[]> = ref([])

const checkWidthLineByPercent = (countPageUsers: number): string => {
	const onePercent = allUsers.value / 100
	const percent = countPageUsers / onePercent
	return Math.round(percent) + '%'
}
</script>

<template>
	<div class="flex-grow flex-shrink basis-2/5 flex flex-col gap-y-2 min-h-60 bg-white rounded-md p-4">
		<div class="flex mb-2 justify-between">
			<div>{{ title }}</div>
			<div
				v-if="dataList.length"
				class="flex gap-x-4"
			>
				<span
					v-for="(i, index) in dataList"
					:key="i"
					class="cursor-pointer"
					:class="{
						'active text-black': isSelectedPage(index),
						'text-gray-text hover:opacity-60 transition duration-300 ease-in-out': !isSelectedPage(index)
					}"
					@click="selectPage(index)"
				>
					{{ i }}
				</span>
			</div>
		</div>
		<template v-if="listDataPages.length && !isLoading">
			<div
				v-for="i in listDataPages"
				:key="i.name"
				class="flex flex-col p-1 rounded-md gap-y-2 group cursor-pointer hover:bg-amber-100 transition duration-300 ease-in-out"
			>
				<div class="flex justify-between">
					<span>{{ i.name }}</span>
					<div class="flex gap-x-4">
						<span
							class="text-gray-text opacity-0 group-hover:opacity-100 transition duration-300 ease-in-out"
						>
							{{ checkWidthLineByPercent(i.visitors) }}
						</span>
						<span>{{ i.visitors }}</span>
					</div>
				</div>
				<div
					class="division h-[2px] bg-green-400"
					:style="{
						width: checkWidthLineByPercent(i.visitors)
					}"
				/>
			</div>
		</template>
		<div
			v-else-if="isLoading && !isError"
			class="w-full h-[200px] flex justify-center items-center"
		>
			<h3 class="text-2xl font-semibold text-gray-700">
				Loading...
			</h3>
		</div>
		<div
			v-else
			class="w-full h-[200px] flex justify-center items-center"
		>
			<h3 class="text-2xl font-semibold text-gray-700">
				An error occurred while loading the chart. Please try again later
			</h3>
		</div>
	</div>
</template>
