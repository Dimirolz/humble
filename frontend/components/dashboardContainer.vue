<script setup lang="ts">
import useGeneralStore from '~/stores/general'

const generalStore = useGeneralStore()

const dashboards = computed(() => {
	return generalStore.dashboards
})
</script>

<template>
	<div class="flex flex-wrap gap-4 mt-4 w-full">
		<user-dashboard
			v-for="(value, key) in dashboards"
			:key="key"
			:title="key"
			:path="value.selectedData"
			:time="value.time"
			:data-list="value.dataList"
		/>
	</div>
</template>
