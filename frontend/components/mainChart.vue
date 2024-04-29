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
  type ChartData, type ChartOptions
} from 'chart.js'
import useGeneralStore from '~/stores/general'
ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement)

const generalStore = useGeneralStore()

const total = computed(() => {
  return generalStore?.topStats || null
})

const mainGraph = computed(() => {
  return generalStore?.mainGraph || null
})

const isLine = ref(false)
const chartComponent = computed(() => {
  return isLine.value ? Line : Bar
})
const chartData: Ref<ChartData> = ref({
  labels: [],
  datasets: [
    {
      backgroundColor: '#0000002a',
      data: [],
      borderRadius: 1,
      borderWidth: 2,
      borderColor: '#0000005a'
    }
  ]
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

onMounted(async () => {
  generalStore.fetchTopStats()
  generalStore.fetchMainGraph()

  chartData.value = {
    ...chartData.value,
    labels: mainGraph?.value?.labels || [],
    datasets: [
      {
        ...chartData.value.datasets[0],
        data: mainGraph?.value?.plot || []
      }
    ]
  }
})

</script>

<template>
  <div class="mt-6 rounded-md overflow-hidden">
    <div class="chart p-6 bg-white">
      <div class="data-metrics flex flex-col gap-y-3">
        <div class="metrics flex gap-3 flex-wrap ">
          <total-stats
              v-if="total"
              :total="total"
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
              v-if="!mainGraph?.length"
              class="main-data h-[300px] w-full"
          >
            <component
                :is="chartComponent"
                :options="chartOptions"
                :data="chartData"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>