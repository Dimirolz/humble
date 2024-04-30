<script setup lang="ts">

const activeUsers = ref(0)

const generateRandom = (maxLimit = 20) => {
  let rand = Math.random() * maxLimit

  rand = Math.floor(rand)

  activeUsers.value = rand
}

onMounted(() => {
  generateRandom()
})

setInterval(() => {
  generateRandom()
}, 20000)

</script>

<template>
  <header class="w-full h-20 justify-between items-center flex max-w-[calc(100vw-32px)] pt-2 text-nowrap">
    <div class="flex gap-x-8">
      <div>ICON</div>
      <div class="flex gap-x-2 items-center">
        <div class="bg-yellow-400 w-2 h-2 rounded-full" />

        <span>{{ activeUsers }}</span>
        <span>
          active visitors
        </span>
      </div>
    </div>
  </header>
</template>

<style lang="scss" scoped>

</style>