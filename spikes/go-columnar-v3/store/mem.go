package store

import (
	"slices"
	"sort"
	"sync"
	"sync/atomic"
)

// memDay is the acknowledged-but-not-compacted tail of one (site, UTC day), in arrival order.
type memDay struct {
	site   string
	day    int64
	lsn    []uint64
	ts     []int64
	typ    []uint8
	user   []UUID
	stable []UUID
	cols   [NumDims][]uint32
	strs   [NumDims][]string
	idx    [NumDims]map[string]uint32
}

func newMemDay(site string, day int64) *memDay {
	m := &memDay{site: site, day: day}
	for i := range m.idx {
		m.idx[i] = map[string]uint32{"": 0}
		m.strs[i] = []string{""}
	}
	return m
}

func (m *memDay) add(lsn uint64, e *Event) {
	m.lsn = append(m.lsn, lsn)
	m.ts = append(m.ts, e.TS)
	m.typ = append(m.typ, e.Type)
	m.user = append(m.user, e.User)
	m.stable = append(m.stable, e.Stable)
	for i := range e.Strs {
		s := e.Strs[i]
		if s == "" {
			m.cols[i] = append(m.cols[i], 0)
			continue
		}
		c, ok := m.idx[i][s]
		if !ok {
			c = uint32(len(m.strs[i]))
			m.idx[i][s] = c
			m.strs[i] = append(m.strs[i], s)
		}
		m.cols[i] = append(m.cols[i], c)
	}
}

// event reconstructs row i.
func (m *memDay) event(i int) Event {
	e := Event{Type: m.typ[i], Site: m.site, TS: m.ts[i], User: m.user[i], Stable: m.stable[i]}
	for d := range e.Strs {
		e.Strs[d] = m.strs[d][m.cols[d][i]]
	}
	return e
}

// memSnap is a read-only prefix of a memDay. Writers only append past it.
type memSnap struct {
	n      int
	lsn    []uint64
	ts     []int64
	typ    []uint8
	user   []UUID
	stable []UUID
	cols   [NumDims][]uint32
	strs   [NumDims][]string
}

func (m *memDay) snap() *memSnap {
	return m.snapN(len(m.ts))
}

func (m *memDay) snapN(n int) *memSnap {
	s := &memSnap{n: n, lsn: m.lsn[:n], ts: m.ts[:n], typ: m.typ[:n], user: m.user[:n], stable: m.stable[:n]}
	for i := range s.cols {
		s.cols[i] = m.cols[i][:n]
		s.strs[i] = m.strs[i][:len(m.strs[i]):len(m.strs[i])]
	}
	return s
}

// countUpTo returns how many rows have lsn <= w (LSNs ascend).
func (m *memDay) countUpTo(w uint64) int {
	return sort.Search(len(m.lsn), func(i int) bool { return m.lsn[i] > w })
}

var viewIDs atomic.Uint64

// mergedView is the pure merge of an optional part with a tail prefix. It is both what a query
// reads for days with a tail and what compaction serializes, so the two cannot diverge. Columns
// are materialized lazily.
type mergedView struct {
	id   uint64
	day  int64
	base dayView // may be nil
	mem  *memSnap

	planOnce sync.Once
	planErr  error
	src      []int32 // >= 0: base row; < 0: ^mem row
	rowUser  []uint32
	users    []UUID
	baseN    int

	tsOnce  sync.Once
	tsv     []int64
	tsErr   error
	typOnce sync.Once
	typv    []uint8
	typErr  error
	frOnce  sync.Once
	frv     *fragTable
	frErr   error
	stOnce  sync.Once
	stc     []uint32
	std     []UUID
	stErr   error
	dimOnce [NumDims]sync.Once
	dimc    [NumDims][]uint32
	dimd    [NumDims][]string
	dimErr  [NumDims]error

	dictOnce [NumDims]sync.Once
	dict     [NumDims]*strDict
	dictErr  [NumDims]error
}

func newMerged(day int64, base dayView, mem *memSnap) *mergedView {
	return &mergedView{id: viewIDs.Add(1) | 1<<63, day: day, base: base, mem: mem}
}

func (v *mergedView) ID() uint64 { return v.id }
func (v *mergedView) Day() int64 { return v.day }
func (v *mergedView) Rows() int {
	n := v.mem.n
	if v.base != nil {
		n += v.base.Rows()
	}
	return n
}

func (v *mergedView) plan() error {
	v.planOnce.Do(func() {
		m := v.mem
		order := make([]int32, m.n)
		for i := range order {
			order[i] = int32(i)
		}
		// Stable: equal (user, ts) stay in LSN order.
		slices.SortStableFunc(order, func(a, b int32) int {
			if c := compareUUID(m.user[a], m.user[b]); c != 0 {
				return c
			}
			switch {
			case m.ts[a] < m.ts[b]:
				return -1
			case m.ts[a] > m.ts[b]:
				return 1
			}
			return 0
		})
		var bTS []int64
		var bF *fragTable
		if v.base != nil {
			var err error
			if bTS, err = v.base.TS(); err != nil {
				v.planErr = err
				return
			}
			if bF, err = v.base.Frags(); err != nil {
				v.planErr = err
				return
			}
			v.baseN = len(bTS)
		}
		n := v.baseN + m.n
		v.src = make([]int32, 0, n)
		v.rowUser = make([]uint32, 0, n)
		i, j := 0, 0 // base row, order index
		f := 0
		emit := func(u UUID, src int32) {
			if len(v.users) == 0 || v.users[len(v.users)-1] != u {
				v.users = append(v.users, u)
			}
			v.src = append(v.src, src)
			v.rowUser = append(v.rowUser, uint32(len(v.users)-1))
		}
		for i < v.baseN || j < m.n {
			if i < v.baseN {
				for int(bF.rows[f+1]) <= i {
					f++
				}
			}
			useBase := j >= m.n
			if !useBase && i < v.baseN {
				c := compareUUID(bF.users[bF.user[f]], m.user[order[j]])
				// A tail row always has a higher LSN than any base row: on ties the base goes first.
				useBase = c < 0 || (c == 0 && bTS[i] <= m.ts[order[j]])
			}
			if useBase {
				emit(bF.users[bF.user[f]], int32(i))
				i++
			} else {
				emit(m.user[order[j]], ^order[j])
				j++
			}
		}
	})
	return v.planErr
}

func compareUUID(a, b UUID) int {
	s, t := a[:], b[:]
	return slices.Compare(s, t)
}

func (v *mergedView) TS() ([]int64, error) {
	v.tsOnce.Do(func() {
		if v.tsErr = v.plan(); v.tsErr != nil {
			return
		}
		var b []int64
		if v.base != nil {
			if b, v.tsErr = v.base.TS(); v.tsErr != nil {
				return
			}
		}
		out := make([]int64, len(v.src))
		for k, s := range v.src {
			if s >= 0 {
				out[k] = b[s]
			} else {
				out[k] = v.mem.ts[^s]
			}
		}
		v.tsv = out
	})
	return v.tsv, v.tsErr
}

func (v *mergedView) Typ() ([]uint8, error) {
	v.typOnce.Do(func() {
		if v.typErr = v.plan(); v.typErr != nil {
			return
		}
		var b []uint8
		if v.base != nil {
			if b, v.typErr = v.base.Typ(); v.typErr != nil {
				return
			}
		}
		out := make([]uint8, len(v.src))
		for k, s := range v.src {
			if s >= 0 {
				out[k] = b[s]
			} else {
				out[k] = v.mem.typ[^s]
			}
		}
		v.typv = out
	})
	return v.typv, v.typErr
}

func (v *mergedView) Frags() (*fragTable, error) {
	v.frOnce.Do(func() {
		if v.frErr = v.plan(); v.frErr != nil {
			return
		}
		ts, err := v.TS()
		if err != nil {
			v.frErr = err
			return
		}
		typ, err := v.Typ()
		if err != nil {
			v.frErr = err
			return
		}
		path, _, err := v.Dim(DimPath)
		if err != nil {
			v.frErr = err
			return
		}
		v.frv = computeFrags(v.rowUser, v.users, ts, typ, path)
	})
	return v.frv, v.frErr
}

// computeFrags derives session fragments. Rows must be ordered by (user, ts, lsn).
func computeFrags(rowUser []uint32, users []UUID, ts []int64, typ []uint8, path []uint32) *fragTable {
	t := &fragTable{users: users}
	for r := range ts {
		if r == 0 || rowUser[r] != rowUser[r-1] || ts[r]-ts[r-1] > gapUS {
			t.rows = append(t.rows, uint32(r))
			t.user = append(t.user, rowUser[r])
			t.first = append(t.first, ts[r])
			t.last = append(t.last, ts[r])
			t.pv = append(t.pv, 0)
			t.entry = append(t.entry, 0)
			t.exit = append(t.exit, 0)
		}
		f := len(t.user) - 1
		t.last[f] = ts[r]
		if typ[r] == TypePageview {
			if t.pv[f] == 0 {
				t.entry[f] = path[r]
			}
			t.exit[f] = path[r]
			t.pv[f]++
		}
	}
	t.rows = append(t.rows, uint32(len(ts)))
	return t
}

func (v *mergedView) Stable() ([]uint32, []UUID, error) {
	v.stOnce.Do(func() {
		if v.stErr = v.plan(); v.stErr != nil {
			return
		}
		var bc []uint32
		var bd []UUID
		if v.base != nil {
			if bc, bd, v.stErr = v.base.Stable(); v.stErr != nil {
				return
			}
		}
		set := make(map[UUID]struct{}, len(bd)+16)
		set[UUID{}] = struct{}{}
		for _, d := range bd {
			set[d] = struct{}{}
		}
		for _, u := range v.mem.stable {
			set[u] = struct{}{}
		}
		dict := make([]UUID, 0, len(set))
		for u := range set {
			dict = append(dict, u)
		}
		slices.SortFunc(dict, compareUUID)
		code := make(map[UUID]uint32, len(dict))
		for i, u := range dict {
			code[u] = uint32(i)
		}
		bm := make([]uint32, len(bd))
		for i, u := range bd {
			bm[i] = code[u]
		}
		out := make([]uint32, len(v.src))
		for k, s := range v.src {
			if s >= 0 {
				out[k] = bm[bc[s]]
			} else {
				out[k] = code[v.mem.stable[^s]]
			}
		}
		v.stc, v.std = out, dict
	})
	return v.stc, v.std, v.stErr
}

func (v *mergedView) Dim(i int) ([]uint32, []string, error) {
	v.dimOnce[i].Do(func() {
		if v.dimErr[i] = v.plan(); v.dimErr[i] != nil {
			return
		}
		var bc []uint32
		var bd []string
		if v.base != nil {
			if bc, bd, v.dimErr[i] = v.base.Dim(i); v.dimErr[i] != nil {
				return
			}
		}
		// Only strings used by rows of this prefix enter the dictionary, so the result is the same
		// whatever else was interned in the tail.
		mc := v.mem.cols[i]
		ms := v.mem.strs[i]
		used := make([]bool, len(ms))
		used[0] = true
		for _, c := range mc {
			used[c] = true
		}
		dict := make([]string, 0, len(bd)+8)
		mOrder := make([]int, 0, len(ms))
		for c, u := range used {
			if u {
				mOrder = append(mOrder, c)
			}
		}
		slices.SortFunc(mOrder, func(a, b int) int {
			switch {
			case ms[a] < ms[b]:
				return -1
			case ms[a] > ms[b]:
				return 1
			}
			return 0
		})
		bm := make([]uint32, len(bd))
		mm := make([]uint32, len(ms))
		a, b := 0, 0
		if len(bd) == 0 {
			dict = append(dict, "") // mOrder[0] is "", handled below by the equality
		}
		for a < len(bd) || b < len(mOrder) {
			switch {
			case b >= len(mOrder) || (a < len(bd) && bd[a] < ms[mOrder[b]]):
				bm[a] = uint32(len(dict))
				dict = append(dict, bd[a])
				a++
			case a >= len(bd) || ms[mOrder[b]] < bd[a]:
				if ms[mOrder[b]] == "" { // only when base is empty
					mm[mOrder[b]] = 0
					b++
					continue
				}
				mm[mOrder[b]] = uint32(len(dict))
				dict = append(dict, ms[mOrder[b]])
				b++
			default:
				bm[a] = uint32(len(dict))
				mm[mOrder[b]] = uint32(len(dict))
				dict = append(dict, bd[a])
				a++
				b++
			}
		}
		out := make([]uint32, len(v.src))
		for k, s := range v.src {
			if s >= 0 {
				out[k] = bm[bc[s]]
			} else {
				out[k] = mm[mc[^s]]
			}
		}
		v.dimc[i], v.dimd[i] = out, dict
	})
	return v.dimc[i], v.dimd[i], v.dimErr[i]
}

// Streaming read path of a merged view: its columns are materialized once, per view.

func (v *mergedView) Dict(i int) (*strDict, error) {
	v.dictOnce[i].Do(func() {
		_, d, err := v.Dim(i)
		if err != nil {
			v.dictErr[i] = err
			return
		}
		v.dict[i] = dictFromStrings(d)
	})
	return v.dict[i], v.dictErr[i]
}

func (v *mergedView) Blocks(need needSet, fn func(*block) error) error {
	return fullBlocks(v, need, fn)
}

func (v *mergedView) Edges() (*edgeTable, error) {
	ft, err := v.Frags()
	if err != nil {
		return nil, err
	}
	return computeEdges(ft, v.day), nil
}

func (v *mergedView) NumUsers() (int, error) {
	if err := v.plan(); err != nil {
		return 0, err
	}
	return len(v.users), nil
}

func (v *mergedView) UserChunks() (int, error) { return 1, nil }

func (v *mergedView) UserChunk(int) ([]UUID, error) {
	if err := v.plan(); err != nil {
		return nil, err
	}
	return v.users, nil
}

func (v *mergedView) StableDict() ([]UUID, error) {
	_, d, err := v.Stable()
	return d, err
}
