import type {MainGraph, Total} from '~/stores/general/interfaces'

export interface State {
  topStats: Total | null
  name: string
  mainGraph: MainGraph | null
  count: number
}

export interface Getters {
  doubleCount: (state: State) => number
}

export interface Actions {
  increment: () => void
  fetchTopStats: () => Promise<void>
  fetchMainGraph: () => Promise<void>)
}