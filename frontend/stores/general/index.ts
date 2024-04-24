import { defineStore } from 'pinia'

export const useGeneralStore = defineStore('general', {
  state: () => (
    {
      count: 0,
      name: 'Eduardo'
    }
  ),
  getters: {
    doubleCount: (state) => state.count * 2,
  },
  actions: {
    increment() {
      this.count++
    },
  },
})