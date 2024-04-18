<script setup lang="ts">

const CLASS_SHADOW = "[&:before]:absolute [&:before]:top-[50px] [&:before]:right-[10px] [&:before]:left-[16px] [&:before]:bottom-0] [&:before]:z-[-2] [&:before]:shadow-[2px_2px_20px_1px_black] [&:before]:transition-shadow] [&:before]:duration-200] [&:before]:ease-in-out] [&:before]:content-['']"
const currentLabel = ref('Past year')
const currentLabel2 = ref('Previous period')
const open = ref(false)
const open2 = ref(false)
const open3 = ref(false)
const open4 = ref(false)

const items = [
  [{
    label: 'ben@example.com',
    slot: 'account',
    disabled: true
  }],
  [{
    label: 'Profile',
    avatar: {
      src: 'https://avatars.githubusercontent.com/u/739984?v=4'
    }
  }],
  [
      {
        label: 'Edit',
        icon: 'i-heroicons-pencil-square-20-solid',
        shortcuts: ['E'],
        click: () => console.log('Edit')
      },
      {
        label: 'Duplicate',
        icon: 'i-heroicons-document-duplicate-20-solid',
        shortcuts: ['D'],
        disabled: true
      }
    ],
  [{
    label: 'Archive',
    icon: 'i-heroicons-archive-box-20-solid'
  }, {
    label: 'Move',
    icon: 'i-heroicons-arrow-right-circle-20-solid'
  }], [{
    label: 'Delete',
    icon: 'i-heroicons-trash-20-solid',
    shortcuts: ['⌘', 'D']
  }]
]

defineShortcuts({
  o: () => open.value = !open.value
})

const isVisible = ref(true)

const observer = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    isVisible.value = entry.isIntersecting
  })
})

onMounted(() => {
  const el = document.getElementById('extraFilters')
  if (!el) return

  observer.observe(el)
})

onBeforeUnmount(() => {
  observer.disconnect()
})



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
      />
      <div class="flex items-center gap-x-2">
        <UIcon name="i-heroicons-magnifying-glass" />
        <UDropdown
            :items="items"
            :popper="{ placement: 'bottom-start' }"
            v-model:open="open3"
        >
          <template #account="{ item }">
            <div class="text-left">
              <p>
                Signed in as
              </p>
              <p class="truncate font-medium text-gray-900 dark:text-white">
                {{ item.label }}
              </p>
            </div>
          </template>
          <button class="flex items-center gap-x-2">
            <div>Filter</div>
            <div
                class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
                :class="{ 'rotate-180': open3 }"
            />
          </button>
        </UDropdown>
      </div>
      <div class="flex items-center gap-x-2">
        <UIcon name="i-fluent-save-16-regular" />
        <UDropdown
            :items="items"
            :popper="{ placement: 'bottom-start' }"
            v-model:open="open4"
        >
          <template #account="{ item }">
            <div class="text-left">
              <p>
                Signed in as
              </p>
              <p class="truncate font-medium text-gray-900 dark:text-white">
                {{ item.label }}
              </p>
            </div>
          </template>
          <button class="flex items-center gap-x-2">
            <div>Views</div>
            <div
                class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
                :class="{ 'rotate-180': open4 }"
            />
          </button>
        </UDropdown>
      </div>
<!--      <UIcon name="fa-solid:align-left" />-->
<!--      <span>Dashboard</span>-->
    </div>
    <div class="flex gap-x-4 items-center">
      <div>
        <UIcon
            name="i-heroicons-chevron-left-20-solid"
            size="2em"
        />
        <UIcon
            name="i-heroicons-chevron-right-20-solid"
            size="2em"
        />
      </div>
      <div class="flex items-center gap-x-2">
        <UIcon name="fa-solid:align-left" />
        <UDropdown
            :items="items"
            :popper="{ placement: 'bottom-start' }"
            v-model:open="open"
        >
          <template #account="{ item }">
            <div class="text-left">
              <p>
                Signed in as
              </p>
              <p class="truncate font-medium text-gray-900 dark:text-white">
                {{ item.label }}
              </p>
            </div>
          </template>
          <button class="flex items-center gap-x-2">
            <div>{{currentLabel}}</div>
            <div
                class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
                :class="{ 'rotate-180': open }"
            />
          </button>
        </UDropdown>
        <UIcon name="i-heroicons-light-bulb" />
        <UDropdown
            :items="items"
            :popper="{ placement: 'bottom-start' }"
            v-model:open="open2"
        >
          <template #account="{ item }">
            <div class="text-left">
              <p>
                Signed in as
              </p>
              <p class="truncate font-medium text-gray-900 dark:text-white">
                {{ item.label }}
              </p>
            </div>
          </template>
          <button class="flex items-center gap-x-2">
            <div>{{currentLabel2}}</div>
            <div
                class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent transition duration-300 ease-in-out"
                :class="{ 'rotate-180': open2 }"
            />
          </button>
        </UDropdown>
<!--<div class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent" /></div>-->
      </div>
<!--      <UIcon name="fa-solid:align-left" />-->
    </div>
  </nav>
</template>