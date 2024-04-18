<script setup lang="ts">
import { Bar } from 'vue-chartjs'
import { Chart as ChartJS, Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale } from 'chart.js'

ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale)

const CLASS_ACTIVE = "text-black bg-[rgba(0,0,0,0.04)] [&:before]:content-[''] [&:before]:w-[1px] [&:before]:h-[77px] [&:before]:absolute [&:before]:bg-black [&:before]:top-[3px] [&:before]:bottom-0 [&:before]:left-0 [&:before]:right-[8px] [&:before]:z-[1] [&:before]:transition-[width,background-color,border-radius] [&:before]:duration-[150ms,100ms,100ms] [&:before]:ease-in-out"
const CLASS_INACTIVE = "text-gray-text"
const classesBlock = (index) => {
  return {
    [CLASS_ACTIVE] : !index,
    [CLASS_INACTIVE]: index
  }
}

const chartData = ref({
      labels: [ 'January', 'February', 'March' ],
      datasets: [
          {
            label: 'Dataset 1',
            backgroundColor: '#f87979',
            data: [40, 20, 12]
          }
      ]
    })
const chartOptions = ref({
  responsive: true
})

</script>

<template>
  <div class="mt-6 rounded-md">
    <div class="chart p-6 bg-amber-100">
      <div class="data-metrics flex flex-col gap-y-3">
        <div class="metrics flex gap-3 flex-wrap ">
          <div
              v-for="(i, index) in 5"
              :key="i"
              class="metric group flex flex-col gap-y-1 min-h-[85px] min-w-[140px] py-3 pl-2 pr-3 relative rounded-md cursor-pointer transition-all duration-150 ease-in-out"
              :class="classesBlock(index)"
          >
            <div
                class="title transition duration-300 ease-in-out text-lg font-medium text-nowrap"
                :class="{ 'group-hover:opacity-60': index }"
            >
              Unique Visitors
            </div>
            <div class="flex gap-x-2">
              <div class="text-2xl text-black">
                1,4K
              </div>
              <div class="flex items-center">
                <div class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent"></div>
                <div class="text-sm" >-13,5%</div>
              </div>
            </div>
          </div>
          <div class="panel flex gap-x-2">
            <UButton
                icon="fa-solid:align-left"
                color="gray"
                class="text-black h-8"
            />

            <UButton
                icon="i-heroicons-light-bulb"
                color="emerald"
                class="text-black h-8"
            />

          </div>
        </div>
        <div class="flex flex-col gap-y-3">

          <div class="main-data h-[300px]">
            <Bar
                id="my-chart-id"
                :options="chartOptions"
                :data="chartData"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>