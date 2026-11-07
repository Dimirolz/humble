package store

import (
	"errors"
	"fmt"
	"sort"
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
	type chainWork struct{ f int32 }
	res := make([][]int64, len(work))
	chainFrags := make([][]int32, len(work))
	errs := make([]error, len(work))
	compiledSteps := make([]funnelCompiled, len(work))
	parallelFor(len(work), func(i int) {
		fc, err := compileFunnel(q, work[i], st)
		if err != nil {
			errs[i] = err
			return
		}
		compiledSteps[i] = fc
		counts := make([]int64, len(q.Steps))
		co := st.chainOf[work[i].ID()]
		for f := 0; f < fc.ft.n(); f++ {
			if co != nil && co[f] >= 0 {
				chainFrags[i] = append(chainFrags[i], int32(f))
				continue
			}
			stage := fc.run(q, f, 0)
			for k := 0; k < stage; k++ {
				counts[k]++
			}
		}
		res[i] = counts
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
	// Sessions crossing midnight: walk their fragments in day order, keeping the state.
	stages := map[int32]int{}
	for i := range work {
		co := st.chainOf[work[i].ID()]
		for _, f := range chainFrags[i] {
			id := co[f]
			stages[id] = compiledSteps[i].run(q, int(f), stages[id])
		}
	}
	for _, stage := range stages {
		for k := 0; k < stage; k++ {
			total[k]++
		}
	}
	return total, nil
}

type funnelCompiled struct {
	ft    *fragTable
	ts    []int64
	typ   []uint8
	base  []rowFilter
	baseF []rowFilter
	none  bool
	steps []funnelStepC
}

type funnelStepC struct {
	typ   int // -1 any
	rowF  []rowFilter
	fragF []rowFilter
	none  bool
}

func compileFunnel(q FunnelQuery, v dayView, st *stitch) (funnelCompiled, error) {
	fc := funnelCompiled{}
	var err error
	if fc.ts, err = v.TS(); err != nil {
		return fc, err
	}
	if fc.typ, err = v.Typ(); err != nil {
		return fc, err
	}
	if fc.ft, err = v.Frags(); err != nil {
		return fc, err
	}
	rs := &resolver{v: v, st: st, ft: fc.ft}
	if fc.base, fc.baseF, fc.none, err = compileFilters(rs, q.Filters); err != nil {
		return fc, err
	}
	fc.steps = make([]funnelStepC, len(q.Steps))
	for i, s := range q.Steps {
		c := &fc.steps[i]
		c.typ = -1
		switch s.Type {
		case "pageview":
			c.typ = int(TypePageview)
		case "custom":
			c.typ = int(TypeCustom)
		}
		if c.rowF, c.fragF, c.none, err = compileFilters(rs, s.Filters); err != nil {
			return fc, err
		}
	}
	return fc, nil
}

// run advances a session's stage over fragment f.
func (fc *funnelCompiled) run(q FunnelQuery, f, stage int) int {
	if fc.none || stage >= len(fc.steps) {
		return stage
	}
	t := fc.ft
	if t.last[f] < q.From || t.first[f] >= q.To {
		return stage
	}
	for _, x := range fc.baseF {
		if !x.allowed[x.codes[f]] {
			return stage
		}
	}
rows:
	for r := t.rows[f]; r < t.rows[f+1]; r++ {
		ts := fc.ts[r]
		if ts < q.From || ts >= q.To {
			continue
		}
		for i := range fc.base {
			if !fc.base[i].allowed[fc.base[i].codes[r]] {
				continue rows
			}
		}
		c := &fc.steps[stage]
		if c.none || (c.typ >= 0 && int(fc.typ[r]) != c.typ) {
			continue
		}
		for i := range c.fragF {
			if !c.fragF[i].allowed[c.fragF[i].codes[f]] {
				continue rows
			}
		}
		for i := range c.rowF {
			if !c.rowF[i].allowed[c.rowF[i].codes[r]] {
				continue rows
			}
		}
		stage++
		if stage == len(fc.steps) {
			return stage
		}
	}
	return stage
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
	type entry struct {
		id  UUID
		bit [2]uint64
	}
	lists := make([][]entry, len(work))
	errs := make([]error, len(work))
	parallelFor(len(work), func(i int) {
		v := work[i]
		sc, sd, err := v.Stable()
		if err != nil {
			errs[i] = err
			return
		}
		ts, err := v.TS()
		if err != nil {
			errs[i] = err
			return
		}
		typ, err := v.Typ()
		if err != nil {
			errs[i] = err
			return
		}
		ft, err := v.Frags()
		if err != nil {
			errs[i] = err
			return
		}
		rs := &resolver{v: v, st: st, ft: ft}
		rowF, fragF, none, err := compileFilters(rs, q.Filters)
		if err != nil {
			errs[i] = err
			return
		}
		if none || len(sd) == 1 {
			return
		}
		seen := make([][2]uint64, len(sd))
		spans := zoneSpans(c.loc, v.Day()*dayUS, (v.Day()+1)*dayUS)
	frags:
		for f := 0; f < ft.n(); f++ {
			for _, x := range fragF {
				if !x.allowed[x.codes[f]] {
					continue frags
				}
			}
		rows:
			for r := ft.rows[f]; r < ft.rows[f+1]; r++ {
				if typ[r] != TypePageview || sc[r] == 0 || ts[r] < q.From || ts[r] >= q.To {
					continue
				}
				for k := range rowF {
					if !rowF[k].allowed[rowF[k].codes[r]] {
						continue rows
					}
				}
				var off int64
				for _, sp := range spans {
					if ts[r] < sp.end {
						off = sp.off
						break
					}
				}
				w := (floorLocal(ts[r]+off, weekUS) - firstWeek) / weekUS
				if w < 0 || w >= 128 {
					errs[i] = errors.New("retention range is limited to 128 weeks")
					return
				}
				seen[sc[r]][w/64] |= 1 << (w % 64)
			}
		}
		for code, b := range seen {
			if b != [2]uint64{} {
				lists[i] = append(lists[i], entry{sd[code], b})
			}
		}
	})
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	all := map[UUID][2]uint64{}
	for _, l := range lists {
		for _, e := range l {
			x := all[e.id]
			x[0] |= e.bit[0]
			x[1] |= e.bit[1]
			all[e.id] = x
		}
	}
	type cell struct {
		cohort, off int
	}
	cells := map[cell]int64{}
	for _, b := range all {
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
