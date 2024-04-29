import type { Store } from 'pinia'
import type {MainGraph, Total} from '~/stores/general/interfaces'
import type {State, Actions, Getters} from '~/stores/general/typesStore'
import type {NAME_STORE} from '~/stores/general/constants'

const actions: Actions = {
  increment (this: Store<typeof NAME_STORE, State, Getters, Actions>) {
    this.count++
  },
  async fetchTopStats (this: Store<typeof NAME_STORE, State, Getters, Actions>): Promise<void> {
    const module: Total = (await import('~/mocks/top_stats.json')).default
    this.topStats = module
  },
  async fetchMainGraph (this: Store<typeof NAME_STORE, State, Getters, Actions>): Promise<void> {
    const module: MainGraph = (await import('~/mocks/mainGraph.json')).default
    this.mainGraph = module
  }
}

export default actions