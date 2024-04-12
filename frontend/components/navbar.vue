<script setup lang="ts">

const CLASS_SHADOW = "[&:before]:absolute [&:before]:top-[50px] [&:before]:right-[10px] [&:before]:left-[16px] [&:before]:bottom-0] [&:before]:z-[-2] [&:before]:shadow-[2px_2px_20px_1px_black] [&:before]:transition-shadow] [&:before]:duration-200] [&:before]:ease-in-out] [&:before]:content-['']"

</script>

<template>
  <nav
      class="navbar sticky top-0 flex justify-between items-center px-1 h-12 bg-light-primary"
      :class="CLASS_SHADOW"
  >
    <div class="flex gap-x-4 items-center">
      <UIcon name="fa-solid:align-left" />
      <span>Dashboard</span>
    </div>
    <div class="flex gap-x-4 items-center">
      <UIcon name="i-heroicons-light-bulb" />
      <UIcon name="i-heroicons-light-bulb" />
      <UIcon name="i-heroicons-light-bulb" />
      <UIcon name="fa-solid:align-left" />
      <UIcon name="fa-solid:align-left" />
      <div class="flex items-center gap-x-2">
        <UIcon name="fa-solid:align-left" />
        <span>Past 7 days</span>
        <div class="border-t-4 border-t-black w-0 h-0 mr-4 border-l-4 border-l-transparent border-r-4 border-r-transparent"></div>
      </div>
      <UIcon name="fa-solid:align-left" />
    </div>
  </nav>
</template>