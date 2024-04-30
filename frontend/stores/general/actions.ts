import type {Store} from 'pinia'
import type {Actions, Getters, State} from '~/stores/general/typesStore'
import type {NAME_STORE} from '~/stores/general/constants'

const actions: Actions = {
  increment (this: Store<typeof NAME_STORE, State, Getters, Actions>) {
    this.count++
  },
  async fetchTopStats (this: Store<typeof NAME_STORE, State, Getters, Actions>): Promise<void> {
    try {
      await new Promise(resolve => setTimeout(resolve, 1000))
      this.topStats = (await import('~/mocks/top_stats.json')).default

      if (!this.selectedTopStats) this.selectTopStats(Object.keys(this.topStats?.top_stats)?.[0] || '')
    } catch (e) {
      console.error('error in fetch topStats', e)
    }
  },
  selectTopStats (this: Store<typeof NAME_STORE, State, Getters, Actions>, key: string): void {
    this.selectedTopStats = key
  },
  forceUpdateData (this: Store<typeof NAME_STORE, State, Getters, Actions>): void {
    this.saltForUpdateData = Math.random()
  }
}

export default actions