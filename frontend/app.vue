<script setup lang="ts">
import useGeneralStore from '~/stores/general'

useSeoMeta({
  title: 'Humble'
})

const generalStore = useGeneralStore()

const saltForUpdateData = computed(() => {
  return generalStore?.saltForUpdateData
})
</script>
<template>
  <div class="container">
    <main-header />

    <extra-filters />

    <filters />

    <main-chart />

    <dashboard-container :key="saltForUpdateData"/>

  </div>
</template>