<script setup lang="ts">

import useGeneralStore from '~/stores/general'

const CLASS_SHADOW = "[&:before]:absolute [&:before]:top-[50px] [&:before]:right-[10px] [&:before]:left-[16px] [&:before]:bottom-0] [&:before]:z-[-2] [&:before]:shadow-[2px_2px_20px_1px_black] [&:before]:transition-shadow] [&:before]:duration-200] [&:before]:ease-in-out] [&:before]:content-['']"
const CLASS_ROTATE = "rotate-180"
const periodLabel = ref('1')
const filterLabel = ref('Filter')
const isOpenPeriod = ref(false)
const isOpenFilter = ref(false)
const generalStore = useGeneralStore()

const itemsFilter = []

const selectPeriod = (key: string) => {

  isOpenPeriod.value = !isOpenPeriod.value
  periodLabel.value = key
}

const itemsPeriod = [
  [
    {
      label: '1',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['Q'],
      click: () => selectPeriod('1')
    },
    {
      label: '2',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['W'],
      click: () => selectPeriod('2')
    },
    {
      label: '3',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['E'],
      click: () => selectPeriod('3')
    },
    {
      label: '4',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['R'],
      click: () => selectPeriod('4')
    },
    {
      label: '5',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['T'],
      click: () => selectPeriod('5')
    },
    {
      label: '6',
      icon: 'i-heroicons-pencil-square-20-solid',
      shortcuts: ['Y'],
      click: () => selectPeriod('6')
    },
  ]
]

defineShortcuts({
  q: () => selectPeriod('1'),
  w: () => selectPeriod('2'),
  e: () => selectPeriod('3'),
  r: () => selectPeriod('4'),
  t: () => selectPeriod('5'),
  y: () => selectPeriod('6')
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
    if (periodLabel.value === firstEl[0].label) return true
  }

  if (directionArrow === 'right') {
    if (periodLabel.value === firstEl[firstEl.length - 1].label) return true
  }

  return false
}

const nextSlide = () => {
  if (isDisabledArrow('right')) return

  const firstEl = itemsPeriod[0]
  const selectedLabelIndex = firstEl.findIndex(item => item.label === periodLabel.value)
  const nextEl = firstEl[selectedLabelIndex + 1]
  selectPeriod(nextEl.label)
  isOpenPeriod.value = false
}

const previousSlide = () => {
  if (isDisabledArrow('left')) return

  const firstEl = itemsPeriod[0]

  const selectedLabelIndex = firstEl.findIndex(item => item.label === periodLabel.value)
  const previousEl = firstEl[selectedLabelIndex - 1]
  selectPeriod(previousEl.label)
  isOpenPeriod.value = false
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
            :items="itemsFilter"
            v-model:open="isOpenFilter"
        >
          <button class="flex items-center gap-x-2 font-normal">
            <div>{{filterLabel}}</div>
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
            :items="itemsPeriod"
            v-model:open="isOpenPeriod"
        >
          <button class="flex items-center gap-x-2">
            <div>{{periodLabel}}</div>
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