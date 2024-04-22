<script setup lang="ts">

const CLASS_ACTIVE = "text-black bg-[rgba(0,0,0,0.04)] [&:before]:content-[''] [&:before]:w-[1px] [&:before]:h-[77px] [&:before]:absolute [&:before]:bg-black [&:before]:top-[3px] [&:before]:bottom-0 [&:before]:left-0 [&:before]:right-[8px] [&:before]:z-[1] [&:before]:transition-[width,background-color,border-radius] [&:before]:duration-[150ms,100ms,100ms] [&:before]:ease-in-out"
const CLASS_INACTIVE = "text-gray-text"
const classesBlock = (index: number) => {
  return {
    [CLASS_ACTIVE] : index === currentIndex.value,
    [CLASS_INACTIVE]: index !== currentIndex.value
  }
}

function formatNumber(num: number) {
  if (num < 1000) {
    return num.toString()
  } else if (num < 1000000) {
    return (num / 1000).toFixed(1) + "k"
  } else {
    return (num / 1000000).toFixed(1) + "m"
  }
}

function formatTime(seconds: number) {
  const totalSeconds = parseInt(seconds, 10);
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;

  return `${minutes}m ${remainingSeconds}s`
}

const processedValue = (item: any) => {
  if (!item) return ''

  if (item.name === 'Visit duration') return formatTime(item.value)

  return formatNumber(item.value)
}

const currentIndex = ref(0)

const selectCurrentIndex = (index: number) => {
  currentIndex.value = index
}


defineProps<{
  totals: any
}>()


</script>
<template>
  <div
      v-for="(item, index) in totals.top_stats"
      :key="item.name"
      class="metric group flex flex-col gap-y-1 min-h-[85px] min-w-[140px] py-3 pl-2 pr-3 relative rounded-md cursor-pointer transition-all duration-150 ease-in-out"
      :class="classesBlock(+index)"
      @click="selectCurrentIndex(+index)"
  >
    <div
        class="title transition duration-300 ease-in-out text-lg font-medium text-nowrap"
        :class="{ 'group-hover:opacity-60': index }"
    >
      {{ item.name }}
    </div>
    <div class="flex gap-x-2">
      <div class="text-2xl text-black">
        {{ processedValue(item) }}
      </div>
      <div class="flex items-center">
        <div
            class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent"
            :class="[item.change ? 'rotate-180' : (item.change === 0 ? 'hidden' : '')]"
        />
        <div class="text-sm" >{{ item.change }}%</div>
      </div>
    </div>
  </div>
</template>