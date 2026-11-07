package store

import (
	"container/heap"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---- per-view plan ----

// valueDim is a dimension as seen in one view: codes over a dictionary, plus chain overrides for
// entry/exit pages (strings from other days get codes after the view's own dictionary).
type valueDim struct {
	dim    int  // row dimension index; -1 for a fragment dimension
	exit   bool // fragment dimension: exit instead of entry
	n      int  // number of codes
	values func(i int) string
	ovr    []uint32 // parallel to the view's viewChains.frag: code of the chained fragment
	remap  []uint32 // prop: code -> deduplicated value number
}

type viewPlan struct {
	v     dayView
	st    *stitch
	chain *viewChains
}

func propSkippable(raw, quoted string) bool {
	// A key that does not occur, and no escape that could spell it: PropValue would return "".
	return !strings.Contains(raw, quoted) && strings.IndexByte(raw, '\\') < 0
}

func (vp *viewPlan) resolve(dim string) (*valueDim, error) {
	if i, ok := dimIndex[dim]; ok {
		d, err := vp.v.Dict(i)
		if err != nil {
			return nil, err
		}
		return &valueDim{dim: i, n: d.n(), values: d.Get}, nil
	}
	if key, ok := strings.CutPrefix(dim, "prop:"); ok {
		d, err := vp.v.Dict(DimProps)
		if err != nil {
			return nil, err
		}
		// Many raw property strings can give the same value: they are one group.
		quoted := `"` + key + `"`
		vals := []string{""}
		seen := map[string]uint32{"": 0}
		remap := make([]uint32, d.n())
		for i := range remap {
			raw := d.Get(i)
			if raw == "" || propSkippable(raw, quoted) {
				continue
			}
			s := PropValue(raw, key)
			c, ok := seen[s]
			if !ok {
				c = uint32(len(vals))
				vals = append(vals, s)
				seen[s] = c
			}
			remap[i] = c
		}
		return &valueDim{dim: DimProps, n: len(vals), remap: remap, values: func(i int) string { return vals[i] }}, nil
	}
	if dim == "entry_page" || dim == "exit_page" {
		d, err := vp.v.Dict(DimPath)
		if err != nil {
			return nil, err
		}
		exit := dim == "exit_page"
		vd := &valueDim{dim: -1, exit: exit, n: d.n(), values: d.Get}
		if vp.chain == nil {
			return vd, nil
		}
		extra := map[string]uint32{}
		var strs []string
		vd.ovr = make([]uint32, len(vp.chain.chain))
		base := uint32(d.n())
		for i, c := range vp.chain.chain {
			s := vp.st.chains[c].entry
			if exit {
				s = vp.st.chains[c].exit
			}
			code, ok := extra[s]
			if !ok {
				code = base + uint32(len(strs))
				strs = append(strs, s)
				extra[s] = code
			}
			vd.ovr[i] = code
		}
		vd.n = d.n() + len(strs)
		vd.values = func(i int) string {
			if i < int(base) {
				return d.Get(i)
			}
			return strs[i-int(base)]
		}
		return vd, nil
	}
	return nil, fmt.Errorf("unknown dimension %q", dim)
}

// rowFilter and fragFilter are one compiled condition for one view.
type rowFilter struct {
	dim     int
	remap   []uint32
	allowed []bool
}

type fragFilter struct {
	exit    bool
	ovr     []uint32
	allowed []bool
}

func compileFilters(vp *viewPlan, filters []Filter) (rowF []rowFilter, fragF []fragFilter, none bool, err error) {
	for _, f := range filters {
		vd, err := vp.resolve(f.Dim)
		if err != nil {
			return nil, nil, false, err
		}
		allowed := make([]bool, vd.n)
		anyOK, allOK := false, true
		for i := range allowed {
			ok, err := matchValue(f.Op, f.Values, vd.values(i))
			if err != nil {
				return nil, nil, false, err
			}
			allowed[i] = ok
			anyOK = anyOK || ok
			allOK = allOK && ok
		}
		if !anyOK {
			return nil, nil, true, nil
		}
		if allOK {
			continue
		}
		if vd.dim < 0 {
			fragF = append(fragF, fragFilter{exit: vd.exit, ovr: vd.ovr, allowed: allowed})
		} else {
			rowF = append(rowF, rowFilter{dim: vd.dim, remap: vd.remap, allowed: allowed})
		}
	}
	return rowF, fragF, false, nil
}

func filterNeeds(need *needSet, rowF []rowFilter, fragF []fragFilter) {
	for i := range rowF {
		need.dim(rowF[i].dim)
	}
	for i := range fragF {
		if fragF[i].exit {
			need.exit = true
		} else {
			need.entry = true
		}
	}
}

// ---- one view's result ----

// partial holds the groups of one view, sorted by key (or bucket), as flat arrays.
type partial struct {
	n                         int
	keys                      []string
	buckets                   []int64
	pv, ev, sess, bounce, dur []int64
	uoff                      []uint32 // n+1: users[uoff[i]:uoff[i+1]] are the group's dense user numbers
	users                     []uint32
	coff                      []uint32
	chains                    []int32
	lazy                      *lazyUsers // rollups: more users of each group, decoded when needed
	slots                     []int32    // while building: the slot of each group
}

// scanState is the reusable per-worker memory of a scan.
type scanState struct {
	pv, ev, sess, bounce, dur []int64
	lastFrag, lastUser        []int32
	touched                   []bool
	nUsers                    []uint32
	pairs                     []uint64
	chainPairs                []uint64
	tmp                       []uint32
	sel                       []uint32
}

var scanPool = sync.Pool{New: func() any { return &scanState{} }}

func growI64Clear(s []int64, n int) []int64 {
	if cap(s) < n {
		return make([]int64, n, n+n/4)
	}
	s = s[:n]
	clear(s)
	return s
}

const (
	gNone = iota
	gRow
	gFrag
	gTime
)

// scanView aggregates one view. Rows are grouped by session fragment, so "first time this fragment
// or user is seen in this group" is an O(1) comparison, and exact. gmap translates the view's user
// codes to dense numbers (nil: use them as they are).
func scanView(c *compiled, v dayView, st *stitch, gmap []uint32) (*partial, error) {
	q := &c.q
	dayStart := v.Day() * dayUS
	whole := q.From <= dayStart && q.To >= dayStart+dayUS
	vp := &viewPlan{v: v, st: st}
	if st != nil {
		vp.chain = st.chainOf[v.ID()]
	}
	if whole {
		if p, ok, err := rollupView(c, v, st, gmap, vp); ok || err != nil {
			return p, err
		}
	}
	rowF, fragF, none, err := compileFilters(vp, q.Filters)
	if err != nil {
		return nil, err
	}
	if none {
		return &partial{}, nil
	}
	mode := gNone
	var spans []zoneSpan
	var keyMin int64
	var group *valueDim
	nSlots := 1
	switch {
	case c.unit != 0:
		mode = gTime
		spans = zoneSpans(c.loc, dayStart, dayStart+dayUS)
		t := dayStart
		keyMax := int64(-1 << 62)
		keyMin = 1 << 62
		for _, sp := range spans {
			a := floorLocal(t+sp.off, c.unit)
			b := floorLocal(sp.end-1+sp.off, c.unit)
			keyMin = min(keyMin, a)
			keyMax = max(keyMax, b)
			t = sp.end
		}
		nSlots = int((keyMax-keyMin)/c.unit) + 1
	case q.GroupBy != "":
		group, err = vp.resolve(q.GroupBy)
		if err != nil {
			return nil, err
		}
		nSlots = group.n
		mode = gRow
		if group.dim < 0 {
			mode = gFrag
		}
	}
	wantV := c.metrics&MVisitors != 0
	wantS := c.metrics&MSessions != 0
	wantP := c.metrics&MPageviews != 0
	wantE := c.metrics&MEvents != 0

	need := needSet{typ: true, ts: !whole || mode == gTime, firstLast: !whole || wantS, pv: wantS, user: wantV}
	filterNeeds(&need, rowF, fragF)
	switch mode {
	case gRow:
		need.dim(group.dim)
	case gFrag:
		if group.exit {
			need.exit = true
		} else {
			need.entry = true
		}
	}

	sc := scanPool.Get().(*scanState)
	defer scanPool.Put(sc)
	pv := growI64Clear(sc.pv, nSlots)
	evs := growI64Clear(sc.ev, nSlots)
	sess := growI64Clear(sc.sess, nSlots)
	bounce := growI64Clear(sc.bounce, nSlots)
	dur := growI64Clear(sc.dur, nSlots)
	sc.pv, sc.ev, sc.sess, sc.bounce, sc.dur = pv, evs, sess, bounce, dur
	if cap(sc.lastFrag) < nSlots {
		sc.lastFrag = make([]int32, nSlots+nSlots/4)
		sc.lastUser = make([]int32, nSlots+nSlots/4)
		sc.touched = make([]bool, nSlots+nSlots/4)
	}
	lastFrag, lastUser, touched := sc.lastFrag[:nSlots], sc.lastUser[:nSlots], sc.touched[:nSlots]
	for i := range lastFrag {
		lastFrag[i], lastUser[i], touched[i] = -1, -1, false
	}
	pairs := sc.pairs[:0]
	chainPairs := sc.chainPairs[:0]
	from, to := q.From, q.To
	singleZone := len(spans) == 1
	var zoneOff int64
	if singleZone {
		zoneOff = spans[0].off
	}
	var chainFrag, chainID []int32
	if vp.chain != nil {
		chainFrag, chainID = vp.chain.frag, vp.chain.chain
	}
	ccur := 0
	// Filters run first, over the codes alone, and leave the numbers of the matching rows. A block
	// with none costs only its filter columns.
	hasF := len(rowF) > 0
	if hasF {
		tables := make([][]uint8, len(rowF))
		for i := range rowF {
			x := &rowF[i]
			need.preDims |= 1 << x.dim
			n := len(x.allowed)
			if x.remap != nil {
				n = len(x.remap)
			}
			t := make([]uint8, n)
			for code := range t {
				k := code
				if x.remap != nil {
					k = int(x.remap[code])
				}
				if x.allowed[k] {
					t[code] = 1
				}
			}
			tables[i] = t
		}
		need.pre = func(b *block) bool {
			sc.sel = growU32(sc.sel, b.rows)
			b.sel = sc.sel[:selectRows(sc.sel, b.dims[rowF[0].dim], tables[0])]
			for i := 1; i < len(rowF) && len(b.sel) > 0; i++ {
				b.sel = b.sel[:refineRows(b.sel, b.dims[rowF[i].dim], tables[i])]
			}
			return len(b.sel) > 0
		}
	}
	err = v.Blocks(need, func(b *block) error {
		sel := b.sel
		selCur := 0
		var gCodes []uint32
		if mode == gRow {
			gCodes = b.dims[group.dim]
			if group.remap != nil {
				sc.tmp = growU32(sc.tmp, len(gCodes))
				if hasF {
					// Only the selected rows are decoded, the others hold anything.
					for _, k := range sel {
						sc.tmp[k] = group.remap[gCodes[k]]
					}
				} else {
					for k, x := range gCodes {
						sc.tmp[k] = group.remap[x]
					}
				}
				gCodes = sc.tmp
			}
		}
	frags:
		for f := 0; f < b.nf; f++ {
			abs := int32(b.firstFrag + f)
			ch := int32(-1)
			ci := -1
			for ccur < len(chainFrag) && chainFrag[ccur] < abs {
				ccur++
			}
			if ccur < len(chainFrag) && chainFrag[ccur] == abs {
				ch, ci = chainID[ccur], ccur
			}
			if !whole && (b.flast[f] < from || b.ffirst[f] >= to) {
				continue
			}
			for i := range fragF {
				x := &fragF[i]
				var code uint32
				switch {
				case ci >= 0:
					code = x.ovr[ci]
				case x.exit:
					code = b.fexit[f]
				default:
					code = b.fentry[f]
				}
				if !x.allowed[code] {
					continue frags
				}
			}
			fragSlot := 0
			if mode == gFrag {
				switch {
				case ci >= 0:
					fragSlot = int(group.ovr[ci])
				case group.exit:
					fragSlot = int(b.fexit[f])
				default:
					fragSlot = int(b.fentry[f])
				}
			}
			var u int32
			if wantV {
				u = int32(b.fuser[f])
			}
			pa, pz := int(b.frows[f]), int(b.frows[f+1])
			if hasF {
				for selCur < len(sel) && sel[selCur] < uint32(pa) {
					selCur++
				}
				e := selCur
				for e < len(sel) && sel[e] < uint32(pz) {
					e++
				}
				pa, pz = selCur, e
				selCur = e
				if pa == pz {
					continue
				}
			}
			for pos := pa; pos < pz; pos++ {
				r := uint32(pos)
				if hasF {
					r = sel[pos]
				}
				var t int64
				if need.ts {
					t = b.ts[r]
					if !whole && (t < from || t >= to) {
						continue
					}
				}
				slot := fragSlot
				switch mode {
				case gRow:
					slot = int(gCodes[r])
				case gTime:
					off := zoneOff
					if !singleZone {
						for _, sp := range spans {
							if t < sp.end {
								off = sp.off
								break
							}
						}
					}
					slot = int((floorLocal(t+off, c.unit) - keyMin) / c.unit)
				}
				if b.typ[r] != uint32(TypePageview) {
					if wantE {
						evs[slot]++
						touched[slot] = true
					}
					continue
				}
				if wantP {
					pv[slot]++
					touched[slot] = true
				}
				if wantV && lastUser[slot] != u {
					lastUser[slot] = u
					g := uint32(u)
					if gmap != nil {
						g = gmap[u]
					}
					pairs = append(pairs, uint64(slot)<<32|uint64(g))
					touched[slot] = true
				}
				if wantS && lastFrag[slot] != abs {
					lastFrag[slot] = abs
					touched[slot] = true
					if ch >= 0 {
						chainPairs = append(chainPairs, uint64(slot)<<32|uint64(ch))
					} else {
						sess[slot]++
						dur[slot] += b.flast[f] - b.ffirst[f]
						if b.fpv[f] == 1 {
							bounce[slot]++
						}
					}
				}
			}
		}
		return nil
	})
	sc.pairs, sc.chainPairs = pairs, chainPairs
	if err != nil {
		return nil, err
	}
	return finishPartial(c, group, mode, keyMin, nSlots, sc, pairs, chainPairs), nil
}

// finishPartial collects the touched slots of a scan state, in key order.
func finishPartial(c *compiled, group *valueDim, mode int, keyMin int64, nSlots int, sc *scanState, pairs, chainPairs []uint64) *partial {
	touched := sc.touched[:nSlots]
	pv, evs, sess, bounce, dur := sc.pv, sc.ev, sc.sess, sc.bounce, sc.dur
	// Collect touched slots in key order.
	order := make([]int32, 0, 64)
	for sl := range touched {
		if touched[sl] {
			order = append(order, int32(sl))
		}
	}
	p := &partial{n: len(order)}
	keyed := mode == gRow || mode == gFrag
	if keyed {
		p.keys = make([]string, len(order))
		for i, sl := range order {
			p.keys[i] = group.values(int(sl))
		}
		// A dictionary's codes are in key order, except for prop values and chain strings.
		if group.remap != nil || group.ovr != nil {
			idx := make([]int32, len(order))
			for i := range idx {
				idx[i] = int32(i)
			}
			sort.Slice(idx, func(a, b int) bool { return p.keys[idx[a]] < p.keys[idx[b]] })
			no := make([]int32, len(order))
			nk := make([]string, len(order))
			for i, x := range idx {
				no[i], nk[i] = order[x], p.keys[x]
			}
			order, p.keys = no, nk
		}
	}
	if mode == gTime {
		p.buckets = make([]int64, len(order))
		for i, sl := range order {
			p.buckets[i] = keyMin + int64(sl)*c.unit
		}
	}
	metric := make([]int64, 5*len(order))
	p.pv, p.ev, p.sess, p.bounce, p.dur = metric[0:len(order):len(order)], metric[len(order):2*len(order):2*len(order)],
		metric[2*len(order):3*len(order):3*len(order)], metric[3*len(order):4*len(order):4*len(order)], metric[4*len(order):]
	pos := make([]int32, nSlots) // slot -> group index
	for i, sl := range order {
		p.pv[i], p.ev[i], p.sess[i], p.bounce[i], p.dur[i] = pv[sl], evs[sl], sess[sl], bounce[sl], dur[sl]
		pos[sl] = int32(i)
	}
	p.uoff, p.users = groupPairs(pairs, pos, len(order))
	if len(chainPairs) > 0 {
		off, ids := groupPairs(chainPairs, pos, len(order))
		p.coff = off
		p.chains = make([]int32, len(ids))
		for i, x := range ids {
			p.chains[i] = int32(x)
		}
	}
	p.slots = order
	return p
}

// selectRows writes the numbers of the rows whose code is allowed, without branching on the data.
func selectRows(sel, codes []uint32, table []uint8) int {
	n := 0
	for r, c := range codes {
		sel[n] = uint32(r)
		n += int(table[c])
	}
	return n
}

// refineRows keeps the selected rows whose code is allowed.
func refineRows(sel, codes []uint32, table []uint8) int {
	n := 0
	for _, r := range sel {
		sel[n] = r
		n += int(table[codes[r]])
	}
	return n
}

// groupPairs is a stable counting sort of (slot, value) pairs into per-group lists.
func groupPairs(pairs []uint64, pos []int32, n int) ([]uint32, []uint32) {
	off := make([]uint32, n+1)
	for _, x := range pairs {
		off[pos[x>>32]+1]++
	}
	for i := 0; i < n; i++ {
		off[i+1] += off[i]
	}
	vals := make([]uint32, len(pairs))
	next := make([]uint32, n)
	copy(next, off[:n])
	for _, x := range pairs {
		g := pos[x>>32]
		vals[next[g]] = uint32(x)
		next[g]++
	}
	return off, vals
}

// ---- merging views ----

type groupRef struct{ p, i int32 }

type mergeCursor struct {
	p   int32
	i   int32
	key string
	bkt int64
}

type mergeHeap struct {
	c    []mergeCursor
	time bool
}

func (h *mergeHeap) Len() int { return len(h.c) }
func (h *mergeHeap) Less(a, b int) bool {
	if h.time {
		return h.c[a].bkt < h.c[b].bkt
	}
	return h.c[a].key < h.c[b].key
}
func (h *mergeHeap) Swap(a, b int) { h.c[a], h.c[b] = h.c[b], h.c[a] }
func (h *mergeHeap) Push(x any)    { h.c = append(h.c, x.(mergeCursor)) }
func (h *mergeHeap) Pop() any {
	x := h.c[len(h.c)-1]
	h.c = h.c[:len(h.c)-1]
	return x
}

// candidate is a merged group that may reach the result; its distinct users are counted last.
type candidate struct {
	r    Row
	refs []groupRef
}

func worse(ob string, a, b *Row) bool { // a ranks after b
	x, y := metricOf(a, ob), metricOf(b, ob)
	if x != y {
		return x < y
	}
	return a.Key > b.Key
}

type topHeap struct {
	c  []*candidate
	ob string
}

func (h *topHeap) Len() int           { return len(h.c) }
func (h *topHeap) Less(a, b int) bool { return worse(h.ob, &h.c[a].r, &h.c[b].r) }
func (h *topHeap) Swap(a, b int)      { h.c[a], h.c[b] = h.c[b], h.c[a] }
func (h *topHeap) Push(x any)         { h.c = append(h.c, x.(*candidate)) }
func (h *topHeap) Pop() any {
	x := h.c[len(h.c)-1]
	h.c = h.c[:len(h.c)-1]
	return x
}

// bitCount counts distinct numbers among lists with a scratch bitset, leaving it clear again.
type bitCount struct {
	words []uint64
	seen  []uint32 // words set from lazily decoded lists
}

func (b *bitCount) count(parts []*partial, refs []groupRef) (int64, error) {
	var n int64
	words := b.words
	b.seen = b.seen[:0]
	for _, ref := range refs {
		p := parts[ref.p]
		for _, g := range p.users[p.uoff[ref.i]:p.uoff[ref.i+1]] {
			w, m := g>>6, uint64(1)<<(g&63)
			x := words[w]
			n += int64((^x & m) >> (g & 63))
			words[w] = x | m
		}
		if p.lazy != nil {
			err := p.lazy.each(ref.i, func(g uint32) {
				w, m := g>>6, uint64(1)<<(g&63)
				x := words[w]
				if x&m == 0 {
					n++
					words[w] = x | m
					b.seen = append(b.seen, w)
				}
			})
			if err != nil {
				return 0, err
			}
		}
	}
	for _, ref := range refs {
		p := parts[ref.p]
		for _, g := range p.users[p.uoff[ref.i]:p.uoff[ref.i+1]] {
			words[g>>6] = 0
		}
	}
	for _, w := range b.seen {
		words[w] = 0
	}
	return n, nil
}

// mergePartials merges the sorted groups of all views. No hash table and no state per group is
// kept except for the groups that can still reach the result.
func mergePartials(c *compiled, st *stitch, parts []*partial, nDense int) ([]Row, error) {
	h := &mergeHeap{time: c.unit != 0}
	for pi, p := range parts {
		if p != nil && p.n > 0 {
			mc := mergeCursor{p: int32(pi)}
			if h.time {
				mc.bkt = p.buckets[0]
			} else if p.keys != nil {
				mc.key = p.keys[0]
			}
			h.c = append(h.c, mc)
		}
	}
	heap.Init(h)
	ob := c.q.OrderBy
	limit := c.q.Limit
	if c.unit != 0 {
		limit = 0
	}
	top := &topHeap{ob: ob}
	var all []*candidate
	var refs []groupRef
	var chainBuf []int32
	var scratch bitCount
	wantV := c.metrics&MVisitors != 0
	orderV := ob == "visitors" && wantV
	if orderV {
		scratch.words = make([]uint64, nDense/64+1)
	}
	for len(h.c) > 0 {
		first := h.c[0]
		var r Row
		if h.time {
			r.Bucket = first.bkt
		} else {
			r.Key = first.key
		}
		refs = refs[:0]
		chainBuf = chainBuf[:0]
		for len(h.c) > 0 && (h.time && h.c[0].bkt == first.bkt || !h.time && h.c[0].key == first.key) {
			top0 := &h.c[0]
			p := parts[top0.p]
			i := top0.i
			r.Pageviews += p.pv[i]
			r.Events += p.ev[i]
			r.Sessions += p.sess[i]
			r.Bounces += p.bounce[i]
			r.DurationUS += p.dur[i]
			refs = append(refs, groupRef{top0.p, i})
			if p.coff != nil {
				chainBuf = append(chainBuf, p.chains[p.coff[i]:p.coff[i+1]]...)
			}
			if int(i)+1 < p.n {
				top0.i = i + 1
				if h.time {
					top0.bkt = p.buckets[i+1]
				} else if p.keys != nil {
					top0.key = p.keys[i+1]
				}
				heap.Fix(h, 0)
			} else {
				heap.Pop(h)
			}
		}
		if len(chainBuf) > 0 {
			slices.Sort(chainBuf)
			chainBuf = slices.Compact(chainBuf)
			for _, id := range chainBuf {
				ch := &st.chains[id]
				r.Sessions++
				r.DurationUS += ch.last - ch.first
				if ch.pv == 1 {
					r.Bounces++
				}
			}
		}
		if orderV {
			var err error
			if r.Visitors, err = scratch.count(parts, refs); err != nil {
				return nil, err
			}
		}
		if limit > 0 && top.Len() == limit && !worse(ob, &top.c[0].r, &r) {
			continue // cannot reach the result: its distinct users are never counted
		}
		cd := &candidate{r: r}
		if wantV && !orderV {
			cd.refs = slices.Clone(refs)
		}
		if limit > 0 {
			heap.Push(top, cd)
			if top.Len() > limit {
				heap.Pop(top)
			}
		} else {
			all = append(all, cd)
		}
	}
	if limit > 0 {
		all = top.c
	}
	if wantV && !orderV {
		var mu sync.Mutex
		var free []*bitCount
		countErrs := make([]error, len(all))
		parallelFor(len(all), func(i int) {
			cd := all[i]
			if len(cd.refs) == 0 {
				return
			}
			mu.Lock()
			var b *bitCount
			if len(free) > 0 {
				b, free = free[len(free)-1], free[:len(free)-1]
			}
			mu.Unlock()
			if b == nil {
				b = &bitCount{words: make([]uint64, nDense/64+1)}
			}
			cd.r.Visitors, countErrs[i] = b.count(parts, cd.refs)
			mu.Lock()
			free = append(free, b)
			mu.Unlock()
		})
		if err := errors.Join(countErrs...); err != nil {
			return nil, err
		}
	}
	rows := make([]Row, len(all))
	for i, cd := range all {
		rows[i] = cd.r
		if c.unit != 0 {
			rows[i].Key = time.UnixMicro(cd.r.Bucket).UTC().Format("2006-01-02T15:04")
		} else {
			rows[i].Key = strings.Clone(cd.r.Key)
		}
	}
	if c.unit != 0 {
		sort.Slice(rows, func(i, j int) bool { return rows[i].Bucket < rows[j].Bucket })
	} else {
		sort.Slice(rows, func(i, j int) bool { return worse(ob, &rows[j], &rows[i]) })
	}
	if c.q.GroupBy == "" && len(rows) == 0 {
		rows = []Row{{}}
	}
	if c.q.Limit > 0 && len(rows) > c.q.Limit {
		rows = rows[:c.q.Limit]
	}
	return rows, nil
}

// Query runs one aggregation.
func (s *Store) Query(q Query) ([]Row, error) {
	c, err := s.compile(q)
	if err != nil {
		return nil, err
	}
	sn, views, err := s.snapshotRead(q.Site)
	if err != nil {
		return nil, err
	}
	defer sn.release()
	var st *stitch
	if c.sessions {
		if st, err = s.stitchFor(q.Site, views); err != nil {
			return nil, err
		}
	}
	work := viewsInRange(views, q.From, q.To)
	var idx *denseIndex
	nDense := 0
	if c.metrics&MVisitors != 0 {
		if idx, err = s.visitorIndex(q.Site, views, work); err != nil {
			return nil, err
		}
		if idx != nil {
			nDense = idx.n
		} else if len(work) == 1 {
			if nDense, err = work[0].NumUsers(); err != nil {
				return nil, err
			}
		}
	}
	parts := make([]*partial, len(work))
	errs := make([]error, len(work))
	parallelFor(len(work), func(i int) {
		var gm []uint32
		if idx != nil {
			gm = idx.maps[work[i].ID()]
		}
		parts[i], errs[i] = scanView(c, work[i], st, gm)
	})
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return mergePartials(c, st, parts, nDense)
}
