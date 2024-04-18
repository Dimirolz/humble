<script setup lang="ts">
</script>
<template>
  <div
      id="extraFilters"
      class="flex gap-x-4 items-center mb-2 text-gray-text "
  >
    <div
        class="flex items-center gap-x-2 cursor-pointer"
        :class="{
          'text-black': true,
          'hover:opacity-60 transition duration-300 ease-in-out': false
        }"
    >
      <UIcon name="fa-solid:align-left" />
      <span>Dashboard</span>
    </div>
    <div
        class="flex items-center gap-x-2 cursor-pointer"
        :class="{
          'text-black': false,
          'hover:opacity-60 transition duration-300 ease-in-out': true
        }"
    >
      <UIcon name="i-mdi-compass-outline" />
      <span>Sessions</span>
    </div>
  </div>
</template>