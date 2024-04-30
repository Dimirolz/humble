<script setup lang="ts">
import { Bar, Line } from 'vue-chartjs'
import {
  Chart as ChartJS,
  Title,
  Tooltip,
  Legend,
  BarElement,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  type ChartData,
  type ChartOptions
} from 'chart.js'
import useGeneralStore from '~/stores/general'
import type {ComputedRef} from 'vue'
ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement)

const generalStore = useGeneralStore()

const topStats = computed(() => {
  return generalStore?.topStats || null
})

const saltForUpdateData = computed(() => {
  return generalStore?.saltForUpdateData
})

const selectedTopStats = computed(() => {
  return generalStore?.selectedTopStats
})

const isLoading = ref(false)

watch(saltForUpdateData, (val) => {
  fetchTopStats()
})

const isLine = ref(false)
const chartComponent = computed(() => {
  return isLine.value ? Line : Bar
})

// @ts-ignore
const chartData: ComputedRef<ChartData> = computed(() => {
  return {
    labels: topStats.value?.labels || [],
    datasets: [
      {
        backgroundColor: '#0000002a',
        data: topStats.value?.top_stats[selectedTopStats.value]?.plot || [],
        borderRadius: 1,
        borderWidth: 2,
        borderColor: '#0000005a'
      }
    ]
  }
})

const chartOptions: Ref<ChartOptions> = ref({
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: {
      display: false,
    }
  }
})

const fetchTopStats = async () => {
  try {
    isLoading.value = true
    await generalStore.fetchTopStats()
  } catch (e) {} finally {
      isLoading.value = false
  }
}

onMounted(async () => {
  fetchTopStats()
})

</script>

<template>
  <div
    v-if="!isLoading || (topStats || chartData?.labels.length)"
    class="mt-6 rounded-md overflow-hidden"
  >
    <div class="p-6 bg-white">
      <div
        v-if="!isLoading"
        class="flex flex-col gap-y-3"
      >
        <div class="metrics flex gap-3 flex-wrap ">
          <total-stats
              v-if="topStats"
              :total="topStats"
          />
          <div class="ml-auto flex gap-x-2">
            <UButton
                icon="fa-solid:align-left"
                color="gray"
                class="text-black h-8"
                :class="{ 'opacity-30': !isLine }"
                @click="isLine = false"
            />

            <UButton
                icon="i-heroicons-light-bulb"
                color="emerald"
                class="text-black h-8"
                :class="{ 'opacity-30': isLine }"
                @click="isLine = true"
            />

          </div>
        </div>
        <div class="flex flex-col gap-y-3">

          <div
            v-if="chartData?.labels.length"
            class="h-[300px] w-full flex items-center justify-center"
          >
            <component
                :is="chartComponent"
                :options="chartOptions"
                :data="chartData"
            />
          </div>
        </div>
      </div>
      <div
        v-else
        class="h-[200px] w-full flex items-center justify-center"
      >
        <h3 class="text-2xl font-semibold text-gray-700">Loading...</h3>
      </div>
    </div>
  </div>
</template>