import type {State} from '~/stores/general/typesStore'

const state = (): State => ({
  topStats: null,
  mainGraph: null,
  name: 'Eduardo',
  count: 0
})

export default state