<script setup lang="ts">
import { Bar, Line } from 'vue-chartjs'
import total from '@/mocks/total.json'
import mainGraph from '@/mocks/mainGraph.json'
import { Chart as ChartJS, Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement } from 'chart.js'
ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement)
const totals: any = ref(null)
const mainGraphs: any = ref(null)
const fetchTotal = async (): Promise<void> => {
  totals.value = await new Promise(res => setTimeout(() => res(total), 200))
}

const fetchMainGraph = async (): Promise<void> => {
  mainGraphs.value = await new Promise(res => setTimeout(() => res(mainGraph), 200))
}

const isLine = ref(false)
const chartComponent = computed(() => {
  return isLine.value ? Line : Bar
})
const chartData = ref({
  labels: [ 'January', 'February', 'March', 'CHEL' ],
  datasets: [
    {
      backgroundColor: '#0000002a',
      data: [40, 20, 12],
      borderRadius: 1,
      borderWidth: 2,
      borderColor: '#0000005a'
    }
  ]
})
const chartOptions = ref({
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: {
      display: false,
    }
  }
})

onMounted(async () => {
  await Promise.all([
    fetchTotal(),
    fetchMainGraph()
  ])

  chartData.value = {
    ...chartData.value,
    labels: mainGraphs.value.labels,
    datasets: [
      {
        ...chartData.value.datasets[0],
        data: mainGraphs.value.plot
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
              v-if="totals"
              :totals="totals"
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

          <div class="main-data h-[300px] w-full">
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