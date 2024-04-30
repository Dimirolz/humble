import type {State} from '~/stores/general/typesStore'

const state = (): State => ({
  topStats: null,
  saltForUpdateData: 0,
  selectedTopStats: '',
  name: 'Eduardo',
  count: 0
})

export default state