<script setup lang="ts">

const dashboards = ref([
  {
    title: 'Top sources',
    data: 'sources',
    dataList: ['pages', 'pages-1', 'pages-2'],
    time: 4000
  },
  {
    title: 'Top pages',
    data: 'pages',
    dataList: ['pages', 'pages-1', 'pages-2'],
    time: 1000
  },
  {
    title: 'Locations',
    data: 'locations',
    dataList: ['pages', 'pages-1', 'pages-2'],
    time: 2000
  },
  {
    title: 'Devices',
    data: 'devices',
    dataList: ['pages', 'pages-1', 'pages-2'],
    time: 5000
  },
  {
    title: 'Goal conversions',
    data: 'conversions',
    dataList: ['pages', 'pages-1', 'pages-2'],
    time: 2000
  }
])

</script>
<template>
  <div class="flex flex-wrap gap-4 mt-4">
    <dashboard
        v-for="item in dashboards"
        :key="item.title"
        :title="item.title"
        :path="item.data"
        :time="item.time"
        :data-list="item.dataList"
    />
  </div>
</template>