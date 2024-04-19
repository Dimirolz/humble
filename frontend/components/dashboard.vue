<script setup lang="ts">
const listData = ref([
    'Pages',
    'Entry Pages',
    'Exit Pages'
])
const listDataPages = ref([
  {
    title: '/',
    count: 918
  },
  {
    title: '/pricing',
    count: 233
  },
  {
    title: '/about',
    count: 563
  },
  {
    title: '/contact',
    count: 123
  },
  {
    title: '/blog',
    count: 783
  },
  {
    title: '/404',
    count: 555
  },
  {
    title: '/500',
    count: 100
  }
])

const allUsers = computed(() => {
  return listDataPages.value.reduce((acc, i) => acc + i.count, 0)
})

const checkWidth = (countPageUsers: any) => {
  const onePercent = allUsers.value / 100
  const percent = countPageUsers / onePercent
  return Math.round(percent) + '%'
}

</script>
<template>
  <div class="grid grid-cols-2 gap-4 mt-4">
    <div
        v-for="i in 10"
        :key="i"
        class="flex flex-col gap-y-2 min-h-60 bg-white rounded-md p-4">

      <div class="flex justify-between">
        <div class="flex gap-x-4">
          <span
              v-for="(i, index) in listData"
              :key="i"
              class="cursor-pointer"
              :class="{
                'active text-black': !index,
                'text-gray-text hover:opacity-60 transition duration-300 ease-in-out': index
              }"
          >
          {{ i }}
        </span>
        </div>
        <UIcon
            name="i-heroicons-light-bulb"
            class="cursor-pointer hover:opacity-60 transition duration-300 ease-in-out"
        />
      </div>
      <div
          v-for="i in listDataPages"
          :key="i.title"
          class="flex flex-col p-1 rounded-md gap-y-2 group cursor-pointer hover:bg-amber-100 transition duration-300 ease-in-out"
      >
        <div class="flex justify-between">
          <span>{{ i.title }}</span>
          <div class="flex gap-x-4">
            <span
                class="text-gray-text opacity-0 group-hover:opacity-100 transition duration-300 ease-in-out"
            >
              {{ checkWidth(i.count) }}
            </span>
            <span>{{ i.count }}</span>
          </div>
        </div>
        <div
            class="division h-[2px] bg-green-400"
            :style="{
              width: checkWidth(i.count)
            }"
        />
      </div>
    </div>
  </div>
</template>