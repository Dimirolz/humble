package store

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Filter is one condition; a query ANDs its filters.
// Dim: a row dimension (DimNames), "entry_page", "exit_page" or "prop:<key>".
// Op: eq, neq, in, contains, prefix. All but "in" use Values[0].
type Filter struct {
	Dim    string   `json:"dim"`
	Op     string   `json:"op"`
	Values []string `json:"values"`
}

// Metric selection for Query.Metrics; zero means all.
const (
	MPageviews = 1 << iota
	MVisitors
	MSessions // sessions, bounces, duration
	MEvents
	MAll = MPageviews | MVisitors | MSessions | MEvents
)

// Query is the single entry point of the engine: new breakdowns are new values of this struct.
//
// Semantics (the same in the DuckDB oracle):
//   - Rows are events with From <= TS < To of Site matching all filters. Session dimensions refer
//     to the whole session, even if part of it lies outside the range.
//   - pageviews: matching pageview rows. events: matching custom rows.
//   - visitors: distinct user ids of matching pageview rows.
//   - sessions: distinct sessions with at least one matching pageview row in the group.
//   - bounces/duration of a group: over those sessions. A bounce is a whole session with exactly one
//     pageview. Duration is last event minus first event of the whole session, of any type.
type Query struct {
	Site    string   `json:"site"`
	From    int64    `json:"from"`
	To      int64    `json:"to"`
	TZ      string   `json:"tz,omitempty"`
	Filters []Filter `json:"filters,omitempty"`
	// GroupBy: "" (totals), any dimension as in Filter, or time:hour, time:day, time:week.
	GroupBy string `json:"group_by,omitempty"`
	Metrics int    `json:"metrics,omitempty"`
	OrderBy string `json:"order_by,omitempty"` // pageviews (default), visitors, sessions, events
	Limit   int    `json:"limit,omitempty"`
}

// Row is one group. Raw sums are exact; ratios are methods so both engines are compared on integers.
type Row struct {
	Key        string // dimension value; for time groups, the local wall-clock bucket start
	Bucket     int64  // for time groups: local wall-clock microseconds of the bucket start
	Pageviews  int64
	Visitors   int64
	Sessions   int64
	Bounces    int64
	DurationUS int64
	Events     int64
}

func (r Row) BounceRate() float64 {
	if r.Sessions == 0 {
		return 0
	}
	return float64(r.Bounces) / float64(r.Sessions)
}

func (r Row) AvgDurationSeconds() float64 {
	if r.Sessions == 0 {
		return 0
	}
	return float64(r.DurationUS) / float64(r.Sessions) / 1e6
}

func (r Row) ViewsPerSession() float64 {
	if r.Sessions == 0 {
		return 0
	}
	return float64(r.Pageviews) / float64(r.Sessions)
}

var dimIndex = func() map[string]int {
	m := map[string]int{}
	for i, n := range DimNames {
		m[n] = i
	}
	return m
}()

// snapshotRead returns the current parts and tail views of a site, sorted by day.
func (s *Store) snapshotRead(site string) (*snapshot, []dayView, error) {
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return nil, nil, errors.New("store closed")
	}
	sn := s.snap
	sn.refs.Add(1)
	days := make(map[int64]dayView, len(sn.parts[site]))
	for d, p := range sn.parts[site] {
		days[d] = p
	}
	type t struct {
		k siteDay
		m *memDay
		n int
		s *memSnap
	}
	var tails []t
	for k, m := range s.tail {
		if k.site == site {
			tails = append(tails, t{k, m, len(m.ts), m.snap()})
		}
	}
	s.mu.RUnlock()
	if len(tails) > 0 {
		s.viewMu.Lock()
		for _, tl := range tails {
			base := sn.parts[site][tl.k.day]
			e, ok := s.views[tl.k]
			if !ok || e.base != base || e.mem != tl.m || e.n != tl.n {
				var b dayView
				if base != nil {
					b = base
				}
				e = viewEnt{base, tl.n, tl.m, newMerged(tl.k.day, b, tl.s)}
				s.views[tl.k] = e
			}
			days[tl.k.day] = e.view
		}
		s.viewMu.Unlock()
	}
	out := make([]dayView, 0, len(days))
	for _, v := range days {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Day() < out[j].Day() })
	return sn, out, nil
}

// stitchFor returns the chain index of a site for exactly these views.
func (s *Store) stitchFor(site string, views []dayView) (*stitch, error) {
	sig := make([]uint64, len(views))
	for i, v := range views {
		sig[i] = v.ID()
	}
	s.viewMu.Lock()
	prev := s.stitches[site]
	s.viewMu.Unlock()
	if prev != nil && slices.Equal(prev.sig, sig) {
		return prev, nil
	}
	st, err := buildStitch(views, prev)
	if err != nil {
		return nil, err
	}
	s.viewMu.Lock()
	s.stitches[site] = st
	s.viewMu.Unlock()
	return st, nil
}

type rowFilter struct {
	codes   []uint32
	allowed []bool
}

func matchValue(op string, values []string, s string) (bool, error) {
	if op != "in" && len(values) != 1 {
		return false, fmt.Errorf("filter op %q needs exactly one value", op)
	}
	switch op {
	case "eq":
		return s == values[0], nil
	case "neq":
		return s != values[0], nil
	case "in":
		return slices.Contains(values, s), nil
	case "contains":
		return strings.Contains(s, values[0]), nil
	case "prefix":
		return strings.HasPrefix(s, values[0]), nil
	}
	return false, fmt.Errorf("unknown filter op %q", op)
}

// PropValue extracts a top-level key from a JSON-ish properties string. Absent, null or unparsable
// is ""; strings unquoted; other scalars and nested values as their JSON text.
func PropValue(props, key string) string {
	if props == "" {
		return ""
	}
	var m map[string]json.RawMessage
	d := json.NewDecoder(strings.NewReader(props))
	if err := d.Decode(&m); err != nil {
		return ""
	}
	if d.More() {
		return ""
	}
	raw, ok := m[key]
	if !ok {
		return ""
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	if raw[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return ""
		}
		return s
	}
	var c bytes.Buffer
	if err := json.Compact(&c, raw); err != nil {
		return ""
	}
	return c.String()
}

// colRef is a dimension as seen in one view: per-row or per-fragment codes over a dictionary.
type colRef struct {
	perFrag bool
	codes   []uint32 // per row or per fragment
	dict    []string // decoded values; for props, code -> extracted value
}

// scanCtx is one query's per-view context.
type resolver struct {
	v  dayView
	st *stitch
	ft *fragTable
}

func (rs *resolver) resolve(dim string) (colRef, error) {
	if i, ok := dimIndex[dim]; ok {
		c, d, err := rs.v.Dim(i)
		if err != nil {
			return colRef{}, err
		}
		return colRef{codes: c, dict: d}, nil
	}
	if key, ok := strings.CutPrefix(dim, "prop:"); ok {
		c, d, err := rs.v.Dim(DimProps)
		if err != nil {
			return colRef{}, err
		}
		vals := make([]string, len(d))
		for i, p := range d {
			vals[i] = PropValue(p, key)
		}
		return colRef{codes: c, dict: vals}, nil
	}
	if dim == "entry_page" || dim == "exit_page" {
		_, d, err := rs.v.Dim(DimPath)
		if err != nil {
			return colRef{}, err
		}
		codes, dict := rs.st.sessionDim(rs.v, rs.ft, d, dim == "exit_page")
		return colRef{perFrag: true, codes: codes, dict: dict}, nil
	}
	return colRef{}, fmt.Errorf("unknown dimension %q", dim)
}

func validDim(d string) bool {
	if _, ok := dimIndex[d]; ok {
		return true
	}
	return d == "entry_page" || d == "exit_page" || strings.HasPrefix(d, "prop:")
}

type bucketUnit int64

const (
	hourUS = int64(3600_000_000)
	weekUS = 7 * dayUS
)

func parseTimeGroup(g string) (int64, bool) {
	switch g {
	case "time:hour":
		return hourUS, true
	case "time:day":
		return dayUS, true
	case "time:week":
		return weekUS, true
	}
	return 0, false
}

// floorLocal truncates local wall-clock microseconds to a bucket. Weeks start on Monday;
// 1969-12-29 was one.
func floorLocal(local, unit int64) int64 {
	if unit == weekUS {
		const mon = -3 * dayUS
		return floorDiv(local-mon, weekUS)*weekUS + mon
	}
	return floorDiv(local, unit) * unit
}

// zoneSpan is a stretch of UTC time with a constant offset.
type zoneSpan struct {
	end, off int64 // exclusive end in UTC micros; offset in micros
}

// zoneSpans lists the offsets of loc over [from, to).
func zoneSpans(loc *time.Location, from, to int64) []zoneSpan {
	var out []zoneSpan
	t := from
	for t < to {
		tm := time.UnixMicro(t).In(loc)
		_, off := tm.Zone()
		_, end := tm.ZoneBounds()
		e := to
		if !end.IsZero() && end.UnixMicro() < to {
			e = end.UnixMicro()
		}
		out = append(out, zoneSpan{e, int64(off) * 1e6})
		t = e
	}
	return out
}

// LocalBucket is the wall-clock bucket of an instant: DST-correct, a repeated fall-back hour merges
// into one bucket, a skipped spring-forward hour has none.
func LocalBucket(ts int64, loc *time.Location, unit int64) int64 {
	_, off := time.UnixMicro(ts).In(loc).Zone()
	return floorLocal(ts+int64(off)*1e6, unit)
}

func metricOf(r *Row, name string) int64 {
	switch name {
	case "visitors":
		return r.Visitors
	case "sessions":
		return r.Sessions
	case "events":
		return r.Events
	}
	return r.Pageviews
}

// partial is one group of one view.
type partial struct {
	key                       string
	bucket                    int64
	pv, ev, sess, bounce, dur int64
	users                     []UUID
	chains                    map[int32]struct{}
}

type compiled struct {
	q        Query
	metrics  int
	unit     int64
	loc      *time.Location
	sessions bool
}

func (s *Store) compile(q Query) (*compiled, error) {
	c := &compiled{q: q, metrics: q.Metrics}
	if c.metrics == 0 {
		c.metrics = MAll
	}
	if q.Site == "" {
		return nil, errors.New("query needs a site")
	}
	if q.To < q.From {
		return nil, errors.New("query range is inverted")
	}
	for _, f := range q.Filters {
		if !validDim(f.Dim) {
			return nil, fmt.Errorf("unknown dimension %q", f.Dim)
		}
		if _, err := matchValue(f.Op, f.Values, ""); err != nil {
			return nil, err
		}
		if f.Dim == "entry_page" || f.Dim == "exit_page" {
			c.sessions = true
		}
	}
	if u, ok := parseTimeGroup(q.GroupBy); ok {
		c.unit = u
	} else if q.GroupBy != "" && !validDim(q.GroupBy) {
		return nil, fmt.Errorf("unknown group %q", q.GroupBy)
	}
	if strings.HasPrefix(q.GroupBy, "time:") && c.unit == 0 {
		return nil, fmt.Errorf("unknown time bucket %q", q.GroupBy)
	}
	if q.GroupBy == "entry_page" || q.GroupBy == "exit_page" || c.metrics&MSessions != 0 {
		c.sessions = true
	}
	tz := q.TZ
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, err
	}
	c.loc = loc
	return c, nil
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
	parts := make([][]partial, len(work))
	errs := make([]error, len(work))
	parallelFor(len(work), func(i int) {
		parts[i], errs[i] = scanView(c, work[i], st)
	})
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return mergePartials(c, st, parts), nil
}

func viewsInRange(views []dayView, from, to int64) []dayView {
	if to <= from {
		return nil
	}
	var out []dayView
	first, last := DayOf(from), DayOf(to-1)
	for _, v := range views {
		if v.Day() >= first && v.Day() <= last {
			out = append(out, v)
		}
	}
	return out
}

func parallelFor(n int, fn func(i int)) {
	if n <= 1 {
		for i := 0; i < n; i++ {
			fn(i)
		}
		return
	}
	var wg sync.WaitGroup
	next := make(chan int, n)
	for i := 0; i < n; i++ {
		next <- i
	}
	close(next)
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				fn(i)
			}
		}()
	}
	wg.Wait()
}

// compileFilters splits filters into per-row and per-fragment ones. none=true means a filter
// excludes everything in this view.
func compileFilters(rs *resolver, filters []Filter) (rowF, fragF []rowFilter, none bool, err error) {
	for _, f := range filters {
		cr, err := rs.resolve(f.Dim)
		if err != nil {
			return nil, nil, false, err
		}
		allowed := make([]bool, len(cr.dict))
		anyOK := false
		allOK := true
		for i, s := range cr.dict {
			ok, err := matchValue(f.Op, f.Values, s)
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
		if cr.perFrag {
			fragF = append(fragF, rowFilter{cr.codes, allowed})
		} else {
			rowF = append(rowF, rowFilter{cr.codes, allowed})
		}
	}
	return rowF, fragF, false, nil
}

// scanView aggregates one view. Rows are grouped by session fragment, so "first time this fragment
// or user is seen in this group" is an O(1) comparison, and exact.
func scanView(c *compiled, v dayView, st *stitch) ([]partial, error) {
	q := &c.q
	dayStart := v.Day() * dayUS
	whole := q.From <= dayStart && q.To >= dayStart+dayUS
	ts, err := v.TS()
	if err != nil {
		return nil, err
	}
	typ, err := v.Typ()
	if err != nil {
		return nil, err
	}
	ft, err := v.Frags()
	if err != nil {
		return nil, err
	}
	rs := &resolver{v: v, st: st, ft: ft}
	rowF, fragF, none, err := compileFilters(rs, q.Filters)
	if err != nil {
		return nil, err
	}
	if none {
		return nil, nil
	}

	// Group mapping: slot of a row or fragment.
	const (
		gNone = iota
		gRow
		gFrag
		gTime
	)
	mode := gNone
	var gCodes []uint32
	var gDict []string
	var spans []zoneSpan
	var keyMin int64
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
		cr, err := rs.resolve(q.GroupBy)
		if err != nil {
			return nil, err
		}
		gCodes, gDict = cr.codes, cr.dict
		nSlots = len(gDict)
		mode = gRow
		if cr.perFrag {
			mode = gFrag
		}
	}

	wantV := c.metrics&MVisitors != 0
	wantS := c.metrics&MSessions != 0
	wantP := c.metrics&MPageviews != 0
	wantE := c.metrics&MEvents != 0

	pv := make([]int64, nSlots)
	evs := make([]int64, nSlots)
	sess := make([]int64, nSlots)
	bounce := make([]int64, nSlots)
	dur := make([]int64, nSlots)
	lastFrag := make([]int32, nSlots)
	lastUser := make([]int32, nSlots)
	for i := range lastFrag {
		lastFrag[i], lastUser[i] = -1, -1
	}
	users := make([][]uint32, nSlots)
	chains := make([]map[int32]struct{}, nSlots)
	var chainOf []int32
	if st != nil {
		chainOf = st.chainOf[v.ID()]
	}
	from, to := q.From, q.To
	singleZone := len(spans) == 1
	var zoneOff int64
	if singleZone {
		zoneOff = spans[0].off
	}
	touched := make([]bool, nSlots)

	nf := ft.n()
frags:
	for f := 0; f < nf; f++ {
		if !whole && (ft.last[f] < from || ft.first[f] >= to) {
			continue
		}
		for _, x := range fragF {
			if !x.allowed[x.codes[f]] {
				continue frags
			}
		}
		fragSlot := 0
		if mode == gFrag {
			fragSlot = int(gCodes[f])
		}
		u := int32(ft.user[f])
	rows:
		for r := ft.rows[f]; r < ft.rows[f+1]; r++ {
			t := ts[r]
			if !whole && (t < from || t >= to) {
				continue
			}
			for i := range rowF {
				if !rowF[i].allowed[rowF[i].codes[r]] {
					continue rows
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
			if typ[r] != TypePageview {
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
				users[slot] = append(users[slot], uint32(u))
				touched[slot] = true
			}
			if wantS && lastFrag[slot] != int32(f) {
				lastFrag[slot] = int32(f)
				touched[slot] = true
				if chainOf != nil && chainOf[f] >= 0 {
					if chains[slot] == nil {
						chains[slot] = map[int32]struct{}{}
					}
					chains[slot][chainOf[f]] = struct{}{}
				} else {
					sess[slot]++
					dur[slot] += ft.last[f] - ft.first[f]
					if ft.pv[f] == 1 {
						bounce[slot]++
					}
				}
			}
		}
	}
	var out []partial
	for sl := 0; sl < nSlots; sl++ {
		if !touched[sl] {
			continue
		}
		p := partial{pv: pv[sl], ev: evs[sl], sess: sess[sl], bounce: bounce[sl], dur: dur[sl], chains: chains[sl]}
		switch mode {
		case gRow, gFrag:
			p.key = gDict[sl]
		case gTime:
			p.bucket = keyMin + int64(sl)*c.unit
		}
		if len(users[sl]) > 0 {
			p.users = make([]UUID, len(users[sl]))
			for i, code := range users[sl] {
				p.users[i] = ft.users[code]
			}
		}
		out = append(out, p)
	}
	return out, nil
}

// unionUUIDs merges sorted lists, removing duplicates.
func unionUUIDs(lists [][]UUID) []UUID {
	switch len(lists) {
	case 0:
		return nil
	case 1:
		return lists[0]
	}
	mid := len(lists) / 2
	var a, b []UUID
	if len(lists) >= 8 {
		var wg sync.WaitGroup
		wg.Add(1)
		go func() { defer wg.Done(); a = unionUUIDs(lists[:mid]) }()
		b = unionUUIDs(lists[mid:])
		wg.Wait()
	} else {
		a, b = unionUUIDs(lists[:mid]), unionUUIDs(lists[mid:])
	}
	out := make([]UUID, 0, max(len(a), len(b)))
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		ah, bh := binary.BigEndian.Uint64(a[i][:8]), binary.BigEndian.Uint64(b[j][:8])
		var c int
		switch {
		case ah < bh:
			c = -1
		case ah > bh:
			c = 1
		default:
			c = compareUUID(a[i], b[j])
		}
		switch {
		case c < 0:
			out = append(out, a[i])
			i++
		case c > 0:
			out = append(out, b[j])
			j++
		default:
			out = append(out, a[i])
			i++
			j++
		}
	}
	out = append(out, a[i:]...)
	return append(out, b[j:]...)
}

type mergeGroup struct {
	r      Row
	users  [][]UUID
	chains map[int32]struct{}
}

func mergePartials(c *compiled, st *stitch, parts [][]partial) []Row {
	groups := map[string]*mergeGroup{}
	buckets := map[int64]*mergeGroup{}
	get := func(p *partial) *mergeGroup {
		var g *mergeGroup
		if c.unit != 0 {
			g = buckets[p.bucket]
			if g == nil {
				g = &mergeGroup{r: Row{Bucket: p.bucket}}
				buckets[p.bucket] = g
			}
			return g
		}
		g = groups[p.key]
		if g == nil {
			g = &mergeGroup{r: Row{Key: p.key}}
			groups[p.key] = g
		}
		return g
	}
	for _, ps := range parts {
		for i := range ps {
			p := &ps[i]
			g := get(p)
			g.r.Pageviews += p.pv
			g.r.Events += p.ev
			g.r.Sessions += p.sess
			g.r.Bounces += p.bounce
			g.r.DurationUS += p.dur
			if p.users != nil {
				g.users = append(g.users, p.users)
			}
			if len(p.chains) > 0 {
				if g.chains == nil {
					g.chains = p.chains
				} else {
					for id := range p.chains {
						g.chains[id] = struct{}{}
					}
				}
			}
		}
	}
	all := make([]*mergeGroup, 0, len(groups)+len(buckets))
	for _, g := range groups {
		all = append(all, g)
	}
	for _, g := range buckets {
		all = append(all, g)
	}
	parallelFor(len(all), func(i int) {
		g := all[i]
		g.r.Visitors = int64(len(unionUUIDs(g.users)))
		for id := range g.chains {
			ch := &st.chains[id]
			g.r.Sessions++
			g.r.DurationUS += ch.last - ch.first
			if ch.pv == 1 {
				g.r.Bounces++
			}
		}
	})
	rows := make([]Row, len(all))
	for i, g := range all {
		rows[i] = g.r
		if c.unit != 0 {
			rows[i].Key = time.UnixMicro(g.r.Bucket).UTC().Format("2006-01-02T15:04")
		}
	}
	if c.unit != 0 {
		sort.Slice(rows, func(i, j int) bool { return rows[i].Bucket < rows[j].Bucket })
	} else {
		ob := c.q.OrderBy
		sort.Slice(rows, func(i, j int) bool {
			a, b := metricOf(&rows[i], ob), metricOf(&rows[j], ob)
			if a != b {
				return a > b
			}
			return rows[i].Key < rows[j].Key
		})
	}
	if c.q.GroupBy == "" && len(rows) == 0 {
		rows = []Row{{}}
	}
	if c.q.Limit > 0 && len(rows) > c.q.Limit {
		rows = rows[:c.q.Limit]
	}
	return rows
}

// PreviousRange returns the comparison period for a range: if both ends are local midnights, the
// same number of local calendar days just before (so DST changes keep day boundaries aligned);
// otherwise the same duration just before.
func PreviousRange(from, to int64, tz string) (int64, int64, error) {
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return 0, 0, err
	}
	a := time.UnixMicro(from).In(loc)
	b := time.UnixMicro(to).In(loc)
	mid := func(t time.Time) bool { h, m, s := t.Clock(); return h == 0 && m == 0 && s == 0 && t.Nanosecond() == 0 }
	if mid(a) && mid(b) {
		days := int(b.Sub(a).Round(24*time.Hour) / (24 * time.Hour))
		return time.Date(a.Year(), a.Month(), a.Day()-days, 0, 0, 0, 0, loc).UnixMicro(), from, nil
	}
	return from - (to - from), from, nil
}

// Compare runs a query on its range and on the previous range.
func (s *Store) Compare(q Query) (cur, prev []Row, err error) {
	if cur, err = s.Query(q); err != nil {
		return nil, nil, err
	}
	pf, pt, err := PreviousRange(q.From, q.To, q.TZ)
	if err != nil {
		return nil, nil, err
	}
	p := q
	p.From, p.To = pf, pt
	prev, err = s.Query(p)
	return cur, prev, err
}

// Realtime counts distinct visitors with a pageview in the 5 minutes before now, tail included.
func (s *Store) Realtime(site string, now int64) (int64, error) {
	rows, err := s.Query(Query{Site: site, From: now - 5*60_000_000, To: now + 1, Metrics: MVisitors})
	if err != nil {
		return 0, err
	}
	return rows[0].Visitors, nil
}
