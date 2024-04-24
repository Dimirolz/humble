<script setup lang="ts">

const dashboards = ref([
  {
    title: 'Top sources',
    data: 'sources'
  },
  {
    title: 'Top pages',
    data: 'pages'
  },
  {
    title: 'Locations',
    data: 'locations'
  },
  {
    title: 'Devices',
    data: 'devices'
  },
  {
    title: 'Goal conversions',
    data: 'goals'
  }
])

</script>
<template>
  <div class="grid grid-cols-2 gap-4 mt-4">
    <dashboard
        v-for="i in 6"
        :key="i"
    />
  </div>
</template>