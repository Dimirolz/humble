package store

import (
	"errors"
	"fmt"
	"sort"
	"sync"
)

// FunnelStep matches events by a type and conditions. Type: "pageview", "custom" or "" (any).
type FunnelStep struct {
	Type    string   `json:"type,omitempty"`
	Filters []Filter `json:"filters"`
}

// FunnelQuery counts sessions completing ordered steps. Only events in [From, To) that pass the base
// Filters take part. A step must match a strictly later event of the same whole session than the
// previous step's match, taken greedily (the earliest possible match of each step).
type FunnelQuery struct {
	Site    string       `json:"site"`
	From    int64        `json:"from"`
	To      int64        `json:"to"`
	Filters []Filter     `json:"filters,omitempty"`
	Steps   []FunnelStep `json:"steps"`
}

// Funnel returns the number of sessions reaching each step. Conversion from step 0 is
// counts[i]/counts[0]; from the previous step counts[i]/counts[i-1].
func (s *Store) Funnel(q FunnelQuery) ([]int64, error) {
	if len(q.Steps) == 0 || len(q.Steps) > 32 {
		return nil, errors.New("a funnel needs 1 to 32 steps")
	}
	for _, f := range q.Filters {
		if !validDim(f.Dim) {
			return nil, fmt.Errorf("unknown dimension %q", f.Dim)
		}
	}
	for _, st := range q.Steps {
		if st.Type != "" && st.Type != "pageview" && st.Type != "custom" {
			return nil, fmt.Errorf("unknown step type %q", st.Type)
		}
		for _, f := range st.Filters {
			if !validDim(f.Dim) {
				return nil, fmt.Errorf("unknown dimension %q", f.Dim)
			}
		}
	}
	sn, views, err := s.snapshotRead(q.Site)
	if err != nil {
		return nil, err
	}
	defer sn.release()
	st, err := s.stitchFor(q.Site, views)
	if err != nil {
		return nil, err
	}
	work := viewsInRange(views, q.From, q.To)
	res := make([][]int64, len(work))
	trans := make([]funnelTrans, len(work))
	errs := make([]error, len(work))
	parallelFor(len(work), func(i int) {
		res[i], trans[i], errs[i] = funnelView(&q, work[i], st)
	})
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	total := make([]int64, len(q.Steps))
	for _, c := range res {
		for k, x := range c {
			total[k] += x
		}
	}
	// Sessions crossing midnight: compose each fragment's stage transition in day order.
	stages := map[int32]int{}
	for i := range work {
		t := &trans[i]
		w := len(q.Steps) + 1
		for k, id := range t.chain {
			stages[id] = int(t.next[k*w+stages[id]])
		}
	}
	for _, stage := range stages {
		for k := 0; k < stage; k++ {
			total[k]++
		}
	}
	return total, nil
}

// funnelTrans holds, for each stitched fragment of a view, the stage it leaves a session in for
// every stage the session could enter with. Blocks are gone once scanned, so the day-order walk
// over a chain works from these tables and needs no second read.
type funnelTrans struct {
	chain []int32
	next  []uint8 // len(chain) x (steps+1)
}

type funnelStepC struct {
	typ   int // -1 any
	rowF  []rowFilter
	fragF []fragFilter
	none  bool
}

type blockFilters struct {
	codes   [][]uint32
	allowed [][]bool
}

func (bf *blockFilters) load(b *block, rowF []rowFilter) {
	bf.codes = bf.codes[:0]
	bf.allowed = bf.allowed[:0]
	for i := range rowF {
		codes := b.dims[rowF[i].dim]
		if rowF[i].remap != nil {
			out := make([]uint32, len(codes))
			for k, x := range codes {
				out[k] = rowF[i].remap[x]
			}
			codes = out
		}
		bf.codes = append(bf.codes, codes)
		bf.allowed = append(bf.allowed, rowF[i].allowed)
	}
}

func fragPasses(fragF []fragFilter, b *block, f, ci int) bool {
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
			return false
		}
	}
	return true
}

func funnelView(q *FunnelQuery, v dayView, st *stitch) ([]int64, funnelTrans, error) {
	var tr funnelTrans
	vp := &viewPlan{v: v, st: st, chain: st.chainOf[v.ID()]}
	base, baseF, none, err := compileFilters(vp, q.Filters)
	if err != nil {
		return nil, tr, err
	}
	counts := make([]int64, len(q.Steps))
	if none {
		return counts, tr, nil
	}
	steps := make([]funnelStepC, len(q.Steps))
	dayStart := v.Day() * dayUS
	whole := q.From <= dayStart && q.To >= dayStart+dayUS
	need := needSet{typ: true, ts: !whole, firstLast: true}
	filterNeeds(&need, base, baseF)
	for i, s := range q.Steps {
		c := &steps[i]
		c.typ = -1
		switch s.Type {
		case "pageview":
			c.typ = int(TypePageview)
		case "custom":
			c.typ = int(TypeCustom)
		}
		if c.rowF, c.fragF, c.none, err = compileFilters(vp, s.Filters); err != nil {
			return nil, tr, err
		}
		filterNeeds(&need, c.rowF, c.fragF)
	}
	var chainFrag, chainID []int32
	if vp.chain != nil {
		chainFrag, chainID = vp.chain.frag, vp.chain.chain
	}
	ccur := 0
	var bfBase blockFilters
	bfSteps := make([]blockFilters, len(steps))
	err = v.Blocks(need, func(b *block) error {
		bfBase.load(b, base)
		for i := range steps {
			if !steps[i].none {
				bfSteps[i].load(b, steps[i].rowF)
			}
		}
		// run advances a session's stage over fragment f.
		run := func(f, ci, stage int) int {
			if stage >= len(steps) || b.flast[f] < q.From || b.ffirst[f] >= q.To || !fragPasses(baseF, b, f, ci) {
				return stage
			}
		rows:
			for r := b.frows[f]; r < b.frows[f+1]; r++ {
				if !whole {
					if ts := b.ts[r]; ts < q.From || ts >= q.To {
						continue
					}
				}
				for i := range bfBase.codes {
					if !bfBase.allowed[i][bfBase.codes[i][r]] {
						continue rows
					}
				}
				c := &steps[stage]
				if c.none || (c.typ >= 0 && int(b.typ[r]) != c.typ) || !fragPasses(c.fragF, b, f, ci) {
					continue
				}
				bf := &bfSteps[stage]
				for i := range bf.codes {
					if !bf.allowed[i][bf.codes[i][r]] {
						continue rows
					}
				}
				stage++
				if stage == len(steps) {
					return stage
				}
			}
			return stage
		}
		for f := 0; f < b.nf; f++ {
			abs := int32(b.firstFrag + f)
			for ccur < len(chainFrag) && chainFrag[ccur] < abs {
				ccur++
			}
			if ccur < len(chainFrag) && chainFrag[ccur] == abs {
				tr.chain = append(tr.chain, chainID[ccur])
				for in := 0; in <= len(steps); in++ {
					tr.next = append(tr.next, uint8(run(f, ccur, in)))
				}
				continue
			}
			stage := run(f, -1, 0)
			for k := 0; k < stage; k++ {
				counts[k]++
			}
		}
		return nil
	})
	return counts, tr, err
}

// RetentionQuery computes weekly cohorts on the stable id: a pageview's Stable, when present.
// humble's user_id rotates daily, so it cannot express retention; see README.
type RetentionQuery struct {
	Site    string   `json:"site"`
	From    int64    `json:"from"`
	To      int64    `json:"to"`
	TZ      string   `json:"tz,omitempty"`
	Filters []Filter `json:"filters,omitempty"`
}

// RetentionCell: users of the cohort (first active local week within the range) active Offset weeks
// after the cohort week. Offset 0 is the cohort's size.
type RetentionCell struct {
	Cohort int64 // local wall-clock micros of the cohort's Monday
	Offset int
	Users  int64
}

// Retention returns cells ordered by cohort, offset.
func (s *Store) Retention(q RetentionQuery) ([]RetentionCell, error) {
	c, err := s.compile(Query{Site: q.Site, From: q.From, To: q.To, TZ: q.TZ, Filters: q.Filters, Metrics: MPageviews})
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
	firstWeek := floorLocal(q.From+offsetAt(q.From, c), weekUS)
	idx, err := s.cachedIndex(s.stblIdx, q.Site, views, stableSources)
	if err != nil {
		return nil, err
	}
	// weeks[dense id] accumulates the weeks an id was active in; it replaces a map keyed by id.
	weeks := make([][2]uint64, idx.n)
	var weeksMu sync.Mutex
	errs := make([]error, len(work))
	parallelFor(len(work), func(i int) {
		errs[i] = retentionView(&q, c, work[i], st, firstWeek, idx.maps[work[i].ID()], weeks, &weeksMu)
	})
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	type cell struct {
		cohort, off int
	}
	cells := map[cell]int64{}
	for _, b := range weeks {
		if b == ([2]uint64{}) {
			continue
		}
		first := -1
		for w := 0; w < 128; w++ {
			if b[w/64]&(1<<(w%64)) != 0 {
				if first < 0 {
					first = w
				}
				cells[cell{first, w - first}]++
			}
		}
	}
	out := make([]RetentionCell, 0, len(cells))
	for k, n := range cells {
		out = append(out, RetentionCell{Cohort: firstWeek + int64(k.cohort)*weekUS, Offset: k.off, Users: n})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Cohort != out[j].Cohort {
			return out[i].Cohort < out[j].Cohort
		}
		return out[i].Offset < out[j].Offset
	})
	return out, nil
}

func retentionView(q *RetentionQuery, c *compiled, v dayView, st *stitch, firstWeek int64, gmap []uint32, weeks [][2]uint64, mu *sync.Mutex) error {
	vp := &viewPlan{v: v, st: st}
	if st != nil {
		vp.chain = st.chainOf[v.ID()]
	}
	rowF, fragF, none, err := compileFilters(vp, q.Filters)
	if err != nil {
		return err
	}
	if none || len(gmap) <= 1 {
		return nil
	}
	need := needSet{typ: true, ts: true, stable: true}
	filterNeeds(&need, rowF, fragF)
	seen := make([][2]uint64, len(gmap))
	spans := zoneSpans(c.loc, v.Day()*dayUS, (v.Day()+1)*dayUS)
	var chainFrag []int32
	if vp.chain != nil {
		chainFrag = vp.chain.frag
	}
	ccur := 0
	var bf blockFilters
	err = v.Blocks(need, func(b *block) error {
		bf.load(b, rowF)
	frags:
		for f := 0; f < b.nf; f++ {
			ci := -1
			abs := int32(b.firstFrag + f)
			for ccur < len(chainFrag) && chainFrag[ccur] < abs {
				ccur++
			}
			if ccur < len(chainFrag) && chainFrag[ccur] == abs {
				ci = ccur
			}
			if !fragPasses(fragF, b, f, ci) {
				continue frags
			}
		rows:
			for r := b.frows[f]; r < b.frows[f+1]; r++ {
				if b.typ[r] != uint32(TypePageview) || b.stable[r] == 0 || b.ts[r] < q.From || b.ts[r] >= q.To {
					continue
				}
				for k := range bf.codes {
					if !bf.allowed[k][bf.codes[k][r]] {
						continue rows
					}
				}
				var off int64
				for _, sp := range spans {
					if b.ts[r] < sp.end {
						off = sp.off
						break
					}
				}
				w := (floorLocal(b.ts[r]+off, weekUS) - firstWeek) / weekUS
				if w < 0 || w >= 128 {
					return errors.New("retention range is limited to 128 weeks")
				}
				seen[b.stable[r]][w/64] |= 1 << (w % 64)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if int(0) >= len(gmap) {
		return nil
	}
	mu.Lock()
	defer mu.Unlock()
	for code, x := range seen {
		if x != ([2]uint64{}) {
			g := gmap[code]
			weeks[g][0] |= x[0]
			weeks[g][1] |= x[1]
		}
	}
	return nil
}

func offsetAt(ts int64, c *compiled) int64 {
	return zoneSpans(c.loc, ts, ts+1)[0].off
}

// Scan calls fn for every live event of a site or all sites ("") from parts and tail. Order is
// unspecified. It backs the crash test's exactly-once check.
func (s *Store) Scan(site string, fn func(Event) error) error {
	s.mu.RLock()
	sites := map[string]bool{}
	for st := range s.snap.parts {
		sites[st] = true
	}
	for k := range s.tail {
		sites[k.site] = true
	}
	s.mu.RUnlock()
	for st := range sites {
		if site != "" && st != site {
			continue
		}
		sn, views, err := s.snapshotRead(st)
		if err != nil {
			return err
		}
		err = func() error {
			defer sn.release()
			for _, v := range views {
				if err := scanViewEvents(st, v, fn); err != nil {
					return err
				}
			}
			return nil
		}()
		if err != nil {
			return err
		}
	}
	return nil
}

func scanViewEvents(site string, v dayView, fn func(Event) error) error {
	ts, err := v.TS()
	if err != nil {
		return err
	}
	typ, err := v.Typ()
	if err != nil {
		return err
	}
	ft, err := v.Frags()
	if err != nil {
		return err
	}
	sc, sd, err := v.Stable()
	if err != nil {
		return err
	}
	var codes [NumDims][]uint32
	var dicts [NumDims][]string
	for i := range codes {
		if codes[i], dicts[i], err = v.Dim(i); err != nil {
			return err
		}
	}
	for f := 0; f < ft.n(); f++ {
		for r := ft.rows[f]; r < ft.rows[f+1]; r++ {
			e := Event{Type: typ[r], Site: site, TS: ts[r], User: ft.users[ft.user[f]], Stable: sd[sc[r]]}
			for i := range e.Strs {
				e.Strs[i] = dicts[i][codes[i][r]]
			}
			if err := fn(e); err != nil {
				return err
			}
		}
	}
	return nil
}
