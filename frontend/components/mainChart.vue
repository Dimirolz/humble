<script lang="ts">

</script>

<template>
  <div class="mt-6 rounded-md">
    <div class="chart p-6 bg-amber-100">
      <div class="data-metrics flex flex-col gap-y-3">
        <div class="metrics flex gap-1.5 flex-wrap ">
          <div
              v-for="(i, index) in 5"
              :key="i"
              class="metric group flex flex-col gap-y-1 min-h-[85px] min-w-[140px] py-3 pl-2 pr-3 relative rounded-md cursor-pointer"
              :class="{
                'active text-black': !index,
                'text-gray-text': index
              }"
          >
            <div
                class="title transition duration-300 ease-in-out text-lg font-medium text-nowrap"
                :class="{ 'group-hover:opacity-60': index }"
            >
              Unique Visitors
            </div>
            <div class="flex gap-x-2">
              <div class="text-2xl text-black">
                1,4K
              </div>
              <div class="flex items-center">
                <div class="arrow down"></div>
                <div class="text-sm" >-13,5%</div>
              </div>
            </div>
          </div>
          <div>

          </div>
        </div>
        <div class="flex flex-col gap-y-3">
          <div class="panel flex gap-x-2">
            <UButton color="gray" class="text-black">
              <UIcon name="fa-solid:align-left" />
            </UButton>

            <UButton color="emerald" class="text-black">
              <UIcon name="i-heroicons-light-bulb" />
            </UButton>

          </div>
          <div class="main-data h-[300px] bg-amber-300 opacity-20"></div>
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>

.arrow {
  border-top: 4px solid black;
  width: 0;
  height: 0;
  margin-right: 4px;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
}

.metric {
  transition: all .15s ease;
  &.active {
    background-color: rgba(0, 0, 0, .04);
    &:before {
      content: "";
      width: 1px;
      height: 77px;
      position: absolute;
      background-color: black;
      top: 3px;
      bottom: 0;
      left: 0;
      right: 2px;
      z-index: 1;
      transition: width .15s ease, background-color .1s ease, border-radius .1s;
    }
  }
}
</style>