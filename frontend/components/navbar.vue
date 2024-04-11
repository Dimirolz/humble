<script lang="ts">

</script>

<template>
  <nav class="navbar sticky top-0 flex justify-between items-center px-1 h-12 bg-light-primary">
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
      </div>
      <UIcon name="fa-solid:align-left" />
    </div>
  </nav>
</template>

<style lang="scss" scoped>
//todo: fix this
.navbar {
  &:before {
    box-shadow: 2px 2px 20px 1px black;
    content: "";
    position: absolute;
    top: 50px;
    right: 10px;
    bottom: 0;
    left: 16px;
    z-index: -2;
    transition: box-shadow 0.2s ease;
  }
}

</style>