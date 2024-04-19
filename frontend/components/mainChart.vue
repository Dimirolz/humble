<script setup lang="ts">
import { Bar, Line } from 'vue-chartjs'
import total from '@/mocks/total.json'
import visitor from '@/mocks/visitor.json'
import growth from '@/mocks/growth.json'
import { Chart as ChartJS, Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement } from 'chart.js'

ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale, PointElement, LineElement)

const CLASS_ACTIVE = "text-black bg-[rgba(0,0,0,0.04)] [&:before]:content-[''] [&:before]:w-[1px] [&:before]:h-[77px] [&:before]:absolute [&:before]:bg-black [&:before]:top-[3px] [&:before]:bottom-0 [&:before]:left-0 [&:before]:right-[8px] [&:before]:z-[1] [&:before]:transition-[width,background-color,border-radius] [&:before]:duration-[150ms,100ms,100ms] [&:before]:ease-in-out"
const CLASS_INACTIVE = "text-gray-text"
const totals: any = ref(null)
const visitors: any = ref(null)
const growths: any= ref(null)

const fetchTotal = async (): Promise<void> => {
  totals.value = await new Promise(res => setTimeout(() => res(total), 200))
}

const fetchVisitor = async (): Promise<void> => {
  visitors.value = await new Promise(res => setTimeout(() => res(visitor), 200))
}

const fetchGrowth = async (): Promise<void> => {
  growths.value = await new Promise(res => setTimeout(() => res(growth), 200))
}

const classesBlock = (index: number) => {
  return {
    [CLASS_ACTIVE] : !index,
    [CLASS_INACTIVE]: index
  }
}

onMounted(async () => {
  await fetchTotal()
  await fetchVisitor()
  await fetchGrowth()
  console.error('qweqwe tot', toRaw(totals.value))
  console.error('qweqwe vis', toRaw(visitors.value))
  console.error('qweqwe grow', toRaw(growths.value))
})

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
  plugins: {
    legend: {
      display: false,
    }
  }
})

</script>

<template>
  <div class="mt-6 rounded-md overflow-hidden">
    <div class="chart p-6 bg-white">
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

          <div class="main-data h-[300px]">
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