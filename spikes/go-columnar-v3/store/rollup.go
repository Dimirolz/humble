package store

import (
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
)

// Per-day rollups, written with each v3 part. Each rollup is a table per value of a dimension:
// pageviews, custom events, and the sessions, bounces and duration of the day's interior fragments,
// plus a list of edge fragments and a list of users, both with at least one pageview of that value.
//
// Exactness: a fragment can only be part of a cross-midnight chain if it is in the edge table, and
// which edge fragments do chain depends on the neighbouring days. So edge fragments are never
// folded into the counters of sessions: the query looks each one up in the stitch, and it costs the
// same as in a scan. Visitors are exact: lists of user codes are mapped to the site's dense numbers
// and counted with a bitset, and only for the groups that can reach the result.
//
// A rollup answers a whole UTC day only, for a group by a rolled-up dimension or entry/exit page or
// nothing or a time bucket holding the whole day, with no filter, or one filter on the group's
// dimension, or (when nothing is grouped by value) one filter that selects exactly one value. Merged
// views (part + tail) and older parts have no rollups. Everything else scans.

// UseRollups switches the rollup path; the differential tester runs both ways.
var UseRollups = true

// RollupHits counts the views answered from a rollup, so tests can see the path is really taken.
var RollupHits atomic.Int64

var rollupDims = [...]int{DimPath, DimRefHost, DimCountry, DimCity, DimOS, DimBrowser, DimDevice, DimUTMMedium, DimUTMSource, DimUTMCampaign, DimEventName}

const (
	rollAll   = len(rollupDims) // one value: the whole day
	rollEntry = rollAll + 1
	rollExit  = rollAll + 2
	numRolls  = rollAll + 3
)

func rollupOfDim(dim int) int {
	return slices.Index(rollupDims[:], dim)
}

// rollupBuilder folds one dimension of a day.
type rollupBuilder struct {
	pv, ev, sess, bounce []uint32
	dur                  []uint64
	lastFrag, lastUser   []int32
	users, edges         []uint64 // (code, user) and (code, edge index), in user order
}

func newRollupBuilder(n int) *rollupBuilder {
	rb := &rollupBuilder{pv: make([]uint32, n), ev: make([]uint32, n), sess: make([]uint32, n), bounce: make([]uint32, n),
		dur: make([]uint64, n), lastFrag: make([]int32, n), lastUser: make([]int32, n)}
	for i := range rb.lastFrag {
		rb.lastFrag[i], rb.lastUser[i] = -1, -1
	}
	return rb
}

// encode writes the two sections: counters, and the user lists (uvarint deltas per code).
func (rb *rollupBuilder) encode() (counters, lists []byte) {
	n := len(rb.pv)
	sortPairs := func(pairs []uint64) ([]uint32, []uint32) {
		pos := make([]int32, n)
		for i := range pos {
			pos[i] = int32(i)
		}
		return groupPairs(pairs, pos, n)
	}
	uoff, uvals := sortPairs(rb.users)
	eoff, evals := sortPairs(rb.edges)
	poff := make([]uint32, n+1)
	for c := 0; c < n; c++ {
		prev := uint32(0)
		for _, u := range uvals[uoff[c]:uoff[c+1]] {
			lists = binary.AppendUvarint(lists, uint64(u-prev))
			prev = u
		}
		poff[c+1] = uint32(len(lists))
	}
	b := binary.AppendUvarint(nil, uint64(n))
	b = binary.AppendUvarint(b, uint64(len(evals)))
	col := func(vals []uint32) {
		e := encodeU32s(nil, vals, CodecPacked)
		b = binary.AppendUvarint(b, uint64(len(e)))
		b = append(b, e...)
	}
	col(rb.pv)
	col(rb.ev)
	col(rb.sess)
	col(rb.bounce)
	e := encodeU64s(nil, rb.dur)
	b = binary.AppendUvarint(b, uint64(len(e)))
	b = append(b, e...)
	col(poff)
	col(eoff)
	col(evals)
	return b, lists
}

// buildRollups computes all rollups of a day from its sorted rows.
func buildRollups(ft *fragTable, typ []uint8, edges *edgeTable, dims *[NumDims][]uint32, dicts *[NumDims][]string) [numRolls]*rollupBuilder {
	var out [numRolls]*rollupBuilder
	var wg sync.WaitGroup
	one := func(r int, codes []uint32, n int) {
		defer wg.Done()
		rb := newRollupBuilder(n)
		ei := 0
		for f := 0; f < ft.n(); f++ {
			edge := -1
			if ei < edges.n() && int(edges.frag[ei]) == f {
				edge, ei = ei, ei+1
			}
			u := int32(ft.user[f])
			for x := ft.rows[f]; x < ft.rows[f+1]; x++ {
				c := uint32(0)
				if codes != nil {
					c = codes[x]
				}
				if typ[x] != TypePageview {
					rb.ev[c]++
					continue
				}
				rb.pv[c]++
				if rb.lastUser[c] != u {
					rb.lastUser[c] = u
					rb.users = append(rb.users, uint64(c)<<32|uint64(uint32(u)))
				}
				if rb.lastFrag[c] != int32(f) {
					rb.lastFrag[c] = int32(f)
					if edge >= 0 {
						rb.edges = append(rb.edges, uint64(c)<<32|uint64(edge))
					} else {
						rb.sess[c]++
						rb.dur[c] += uint64(ft.last[f] - ft.first[f])
						if ft.pv[f] == 1 {
							rb.bounce[c]++
						}
					}
				}
			}
		}
		out[r] = rb
	}
	frag := func(r int, codes []uint32, n int) {
		defer wg.Done()
		rb := newRollupBuilder(n)
		ei := 0
		for f := 0; f < ft.n(); f++ {
			if ei < edges.n() && int(edges.frag[ei]) == f {
				ei++ // decided at query time: a chained fragment takes the chain's entry and exit
				continue
			}
			c := codes[f]
			rb.pv[c] += ft.pv[f]
			rb.ev[c] += ft.rows[f+1] - ft.rows[f] - ft.pv[f]
			if ft.pv[f] == 0 {
				continue
			}
			if rb.lastUser[c] != int32(ft.user[f]) {
				rb.lastUser[c] = int32(ft.user[f])
				rb.users = append(rb.users, uint64(c)<<32|uint64(ft.user[f]))
			}
			rb.sess[c]++
			rb.dur[c] += uint64(ft.last[f] - ft.first[f])
			if ft.pv[f] == 1 {
				rb.bounce[c]++
			}
		}
		out[r] = rb
	}
	wg.Add(numRolls)
	for r, d := range rollupDims {
		go one(r, dims[d], len(dicts[d]))
	}
	go one(rollAll, nil, 1)
	go frag(rollEntry, ft.entry, len(dicts[DimPath]))
	go frag(rollExit, ft.exit, len(dicts[DimPath]))
	wg.Wait()
	return out
}

// rollupTable is a decoded counters section.
type rollupTable struct {
	n                    int
	pv, ev, sess, bounce []uint32
	dur                  []uint64
	poff, eoff, eids     []uint32
}

var errRollup = errors.New("bad rollup")

// decodeRollup checks everything a query will index with. nEdges < 0: the edges are not needed.
func decodeRollup(b []byte, wantN, nEdges, listLen int) (*rollupTable, error) {
	n, k := binary.Uvarint(b)
	if k <= 0 || n != uint64(wantN) {
		return nil, errRollup
	}
	b = b[k:]
	ne, k := binary.Uvarint(b)
	if k <= 0 || ne > uint64(len(b))*64 { // packed columns take at least a bit per value, or are constant
		return nil, errRollup
	}
	if nEdges >= 0 && ne > uint64(nEdges)*uint64(max(wantN, 1)) {
		return nil, errRollup
	}
	b = b[k:]
	next := func() ([]byte, bool) {
		l, k := binary.Uvarint(b)
		if k <= 0 || l > uint64(len(b)-k) {
			return nil, false
		}
		e := b[k : k+int(l)]
		b = b[k+int(l):]
		return e, true
	}
	t := &rollupTable{n: int(n)}
	buf := make([]uint32, 6*int(n)+2+int(ne))
	for i, dst := range []*[]uint32{&t.pv, &t.ev, &t.sess, &t.bounce} {
		*dst = buf[i*int(n) : (i+1)*int(n)]
		e, ok := next()
		if !ok || decodeU32s(e, *dst) != nil {
			return nil, errRollup
		}
	}
	t.dur = make([]uint64, n)
	e, ok := next()
	if !ok || decodeU64s(e, t.dur) != nil {
		return nil, errRollup
	}
	t.poff = buf[4*int(n) : 5*int(n)+1]
	t.eoff = buf[5*int(n)+1 : 6*int(n)+2]
	t.eids = buf[6*int(n)+2:]
	for _, dst := range [][]uint32{t.poff, t.eoff, t.eids} {
		e, ok := next()
		if !ok || decodeU32s(e, dst) != nil {
			return nil, errRollup
		}
	}
	if len(b) != 0 || t.poff[0] != 0 || t.eoff[0] != 0 || t.poff[n] != uint32(listLen) || t.eoff[n] != uint32(ne) {
		return nil, errRollup
	}
	for i := 0; i < int(n); i++ {
		if t.poff[i] > t.poff[i+1] || t.eoff[i] > t.eoff[i+1] {
			return nil, errRollup
		}
	}
	if nEdges >= 0 {
		for _, x := range t.eids {
			if int(x) >= nEdges {
				return nil, errRollup
			}
		}
	}
	return t, nil
}

// lazyUsers are the user lists of a rollup partial: decoded only for groups that reach the result.
type lazyUsers struct {
	lists  []byte
	offs   []int32 // group -> code, or -1 for none
	poff   []uint32
	gmap   []uint32
	nUsers uint32
}

// each calls fn with the dense number of every user of group i.
func (l *lazyUsers) each(i int32, fn func(g uint32)) error {
	c := l.offs[i]
	if c < 0 {
		return nil
	}
	b := l.lists[l.poff[c]:l.poff[c+1]]
	u := uint64(0)
	for off := 0; off < len(b); {
		d, k := binary.Uvarint(b[off:])
		if k <= 0 {
			return errRollup
		}
		off += k
		u += d
		if u >= uint64(l.nUsers) {
			return errRollup
		}
		if l.gmap != nil {
			fn(l.gmap[u])
		} else {
			fn(uint32(u))
		}
	}
	return nil
}

// rollupView answers one whole day from its rollups. ok is false when it cannot.
func rollupView(c *compiled, v dayView, st *stitch, gmap []uint32, vp *viewPlan) (*partial, bool, error) {
	p, isPart := v.(*part)
	if !UseRollups || !isPart || p.v3 == nil {
		return nil, false, nil
	}
	q := &c.q
	dayStart := p.day * dayUS
	if q.From > dayStart || q.To < dayStart+dayUS {
		return nil, false, nil
	}
	// Without this, a query that ends up scanning would resolve its dimensions twice.
	rollable := func(dim string) bool {
		i, ok := dimIndex[dim]
		return ok && rollupOfDim(i) >= 0
	}
	if len(q.Filters) > 1 || (len(q.Filters) == 1 && !rollable(q.Filters[0].Dim)) {
		return nil, false, nil
	}
	if g := q.GroupBy; c.unit == 0 && g != "" && g != "entry_page" && g != "exit_page" && !rollable(g) {
		return nil, false, nil
	}
	rowF, fragF, none, err := compileFilters(vp, q.Filters)
	if err != nil {
		return nil, false, err
	}
	if none {
		RollupHits.Add(1)
		return &partial{}, true, nil
	}
	if len(fragF) > 0 || len(rowF) > 1 {
		return nil, false, nil
	}
	var filter *rowFilter
	if len(rowF) == 1 {
		filter = &rowF[0]
		if filter.remap != nil || rollupOfDim(filter.dim) < 0 {
			return nil, false, nil
		}
	}
	var (
		group  *valueDim
		bucket int64
		r      int
		only   = -1 // single-group: the one code that counts, or all
	)
	switch {
	case c.unit != 0:
		spans := zoneSpans(c.loc, dayStart, dayStart+dayUS)
		t := dayStart
		for i, sp := range spans {
			a, z := floorLocal(t+sp.off, c.unit), floorLocal(sp.end-1+sp.off, c.unit)
			if a != z || (i > 0 && a != bucket) {
				return nil, false, nil
			}
			bucket = a
			t = sp.end
		}
	case q.GroupBy != "":
		if group, err = vp.resolve(q.GroupBy); err != nil {
			return nil, false, err
		}
	}
	nSlots := 1
	switch {
	case group == nil:
		r = rollAll
		if filter != nil {
			// One value only: over several, a session or user in two of them would count twice.
			for code, ok := range filter.allowed {
				if ok {
					if only >= 0 {
						return nil, false, nil
					}
					only = code
				}
			}
			r = rollupOfDim(filter.dim)
		}
	case group.dim < 0:
		if filter != nil {
			return nil, false, nil
		}
		r = rollEntry
		if group.exit {
			r = rollExit
		}
		nSlots = group.n
	default:
		if group.remap != nil || rollupOfDim(group.dim) < 0 || (filter != nil && filter.dim != group.dim) {
			return nil, false, nil
		}
		r = rollupOfDim(group.dim)
		nSlots = group.n
	}

	wantV := c.metrics&MVisitors != 0
	wantS := c.metrics&MSessions != 0
	wantP := c.metrics&MPageviews != 0
	wantE := c.metrics&MEvents != 0
	edges := &edgeTable{}
	nEdges := -1
	if wantS || r == rollEntry || r == rollExit {
		if edges, err = p.Edges(); err != nil {
			return nil, false, err
		}
		nEdges = edges.n()
	}
	nUsers, err := p.NumUsers()
	if err != nil {
		return nil, false, err
	}
	wantN := 1
	switch {
	case r == rollEntry || r == rollExit:
		d, err := p.Dict(DimPath)
		if err != nil {
			return nil, false, err
		}
		wantN = d.n()
		if nSlots < wantN {
			return nil, false, partCorrupt(p, errRollup)
		}
	case r != rollAll:
		d, err := p.Dict(rollupDims[r])
		if err != nil {
			return nil, false, err
		}
		wantN = d.n()
	}
	if only >= wantN || (group != nil && group.dim >= 0 && nSlots != wantN) {
		return nil, false, partCorrupt(p, errRollup)
	}
	// The lists stay readable until the merge, in their own buffer.
	var lists []byte
	if s := &p.v3.secs[psRoll0+2*r+1]; s.clen > 0 && wantV {
		if lists, err = p.readSec(psRoll0+2*r+1, &blockBuf{}); err != nil {
			return nil, false, err
		}
	}
	buf := blockPool.Get().(*blockBuf)
	defer blockPool.Put(buf)
	counters, err := p.readSec(psRoll0+2*r, buf)
	if err != nil {
		return nil, false, err
	}
	t, err := decodeRollup(counters, wantN, nEdges, int(p.v3.secs[psRoll0+2*r+1].rawLen))
	if err != nil {
		return nil, false, partCorrupt(p, err)
	}

	sc := scanPool.Get().(*scanState)
	defer scanPool.Put(sc)
	pv := growI64Clear(sc.pv, nSlots)
	evs := growI64Clear(sc.ev, nSlots)
	sess := growI64Clear(sc.sess, nSlots)
	bounce := growI64Clear(sc.bounce, nSlots)
	dur := growI64Clear(sc.dur, nSlots)
	sc.pv, sc.ev, sc.sess, sc.bounce, sc.dur = pv, evs, sess, bounce, dur
	if cap(sc.touched) < nSlots {
		sc.lastFrag = make([]int32, nSlots+nSlots/4)
		sc.lastUser = make([]int32, nSlots+nSlots/4)
		sc.touched = make([]bool, nSlots+nSlots/4)
	}
	touched := sc.touched[:nSlots]
	clear(touched)
	pairs := sc.pairs[:0]
	chainPairs := sc.chainPairs[:0]
	var chain *viewChains
	if st != nil {
		chain = st.chainOf[p.ID()]
	}
	chainAt := func(f int32) int32 {
		if chain == nil {
			return -1
		}
		i, ok := slices.BinarySearch(chain.frag, f)
		if !ok {
			return -1
		}
		return int32(i)
	}
	// slotCode says which group a code's counters belong to.
	lazyCode := make([]int32, nSlots)
	for i := range lazyCode {
		lazyCode[i] = -1
	}
	addEdgeSession := func(slot int, e int) {
		ci := chainAt(edges.frag[e])
		touched[slot] = true
		if ci >= 0 {
			chainPairs = append(chainPairs, uint64(slot)<<32|uint64(chain.chain[ci]))
			return
		}
		sess[slot]++
		dur[slot] += edges.last[e] - edges.first[e]
		if edges.pv[e] == 1 {
			bounce[slot]++
		}
	}
	for code := 0; code < t.n; code++ {
		slot := code
		if group == nil {
			slot = 0
			if only >= 0 && code != only {
				continue
			}
		} else if filter != nil && !filter.allowed[code] {
			continue
		}
		if wantE && t.ev[code] > 0 {
			evs[slot] = int64(t.ev[code])
			touched[slot] = true
		}
		if t.pv[code] == 0 && t.eoff[code] == t.eoff[code+1] {
			continue
		}
		if wantP && t.pv[code] > 0 {
			pv[slot] = int64(t.pv[code])
			touched[slot] = true
		}
		if wantV && t.poff[code] < t.poff[code+1] {
			lazyCode[slot] = int32(code)
			touched[slot] = true
		}
		if wantS {
			if t.sess[code] > 0 {
				sess[slot] += int64(t.sess[code])
				bounce[slot] += int64(t.bounce[code])
				dur[slot] += int64(t.dur[code])
				touched[slot] = true
			}
			for _, e := range t.eids[t.eoff[code]:t.eoff[code+1]] {
				addEdgeSession(slot, int(e))
			}
		}
	}
	if group != nil && group.dim < 0 {
		for e := 0; e < edges.n(); e++ {
			ci := chainAt(edges.frag[e])
			var slot int
			switch {
			case ci >= 0:
				slot = int(group.ovr[ci])
			case group.exit:
				slot = int(edges.exit[e])
			default:
				slot = int(edges.entry[e])
			}
			if slot >= nSlots {
				return nil, false, partCorrupt(p, errRollup)
			}
			if wantE && edges.rows[e] > edges.pv[e] {
				evs[slot] += int64(edges.rows[e] - edges.pv[e])
				touched[slot] = true
			}
			if edges.pv[e] == 0 {
				continue
			}
			if wantP {
				pv[slot] += int64(edges.pv[e])
				touched[slot] = true
			}
			if wantV {
				g := edges.ucode[e]
				if int(g) >= nUsers {
					return nil, false, partCorrupt(p, errRollup)
				}
				if gmap != nil {
					g = gmap[g]
				}
				pairs = append(pairs, uint64(slot)<<32|uint64(g))
				touched[slot] = true
			}
			if wantS {
				if ci >= 0 {
					chainPairs = append(chainPairs, uint64(slot)<<32|uint64(chain.chain[ci]))
					touched[slot] = true
				} else {
					sess[slot]++
					dur[slot] += edges.last[e] - edges.first[e]
					if edges.pv[e] == 1 {
						bounce[slot]++
					}
					touched[slot] = true
				}
			}
		}
	}
	sc.pairs, sc.chainPairs = pairs, chainPairs
	mode := gRow
	switch {
	case group == nil && c.unit != 0:
		mode = gTime
	case group == nil:
		mode = gNone
	case group.dim < 0:
		mode = gFrag
	}
	out := finishPartial(c, group, mode, bucket, nSlots, sc, pairs, chainPairs)
	if wantV && lists != nil {
		l := &lazyUsers{lists: lists, poff: t.poff, gmap: gmap, nUsers: uint32(nUsers), offs: make([]int32, out.n)}
		for i, sl := range out.slots {
			l.offs[i] = lazyCode[sl]
		}
		out.lazy = l
	}
	out.slots = nil
	RollupHits.Add(1)
	return out, true, nil
}

func partCorrupt(p *part, err error) error {
	return fmt.Errorf("%w: %s: %v", ErrPartCorrupt, p.path, err)
}
