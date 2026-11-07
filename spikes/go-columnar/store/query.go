package store

import (
	"math"
	"sort"
)

const usPerDay = int64(86400) * 1e6

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b < 0 {
		q--
	}
	return q
}

// Row is a dimension value with its count and its share of all rows in range.
type Row struct {
	Key     string
	Count   int
	Percent float64
}

// scan is the [lo, hi) row range of one partition within the time range.
type scan struct {
	p      *part
	lo, hi int
}

func (s *Store) scans(t *table, site string, from, to int64) []scan {
	s.mu.RLock()
	parts := s.parts[site][t]
	s.mu.RUnlock()
	var out []scan
	fromDay, toDay := floorDiv(from, usPerDay), floorDiv(to, usPerDay)
	for _, p := range parts {
		if p.day < fromDay || p.day > toDay {
			continue
		}
		lo, hi := 0, p.n
		if p.day == fromDay || p.day == toDay {
			ts := p.col(0).ts
			lo = sort.Search(p.n, func(i int) bool { return ts[i] >= from })
			hi = sort.Search(p.n, func(i int) bool { return ts[i] > to })
		}
		if lo < hi {
			out = append(out, scan{p, lo, hi})
		}
	}
	return out
}

func (s *Store) dictOf(t *table, c string) *dict { return s.dicts[t.cols[t.idx[c]].dict] }

func (s *Store) pageviewCode() (uint16, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	c, ok := s.dicts["event_type"].codes["pageview"]
	return uint16(c), ok
}

// Events queries all carry humble's event_type = 'pageview' predicate.

// Pageviews counts pageviews in range.
func (s *Store) Pageviews(site string, from, to int64) int {
	pv, ok := s.pageviewCode()
	if !ok {
		return 0
	}
	n := 0
	et := events.idx["event_type"]
	for _, sc := range s.scans(events, site, from, to) {
		for _, v := range sc.p.col(et).u16[sc.lo:sc.hi] {
			if v == pv {
				n++
			}
		}
	}
	return n
}

type bitset []uint64

func newBitset(n int) bitset { return make(bitset, n/64+1) }

// add returns true if the bit was not set.
func (b bitset) add(i uint32) bool {
	w, m := i>>6, uint64(1)<<(i&63)
	if b[w]&m != 0 {
		return false
	}
	b[w] |= m
	return true
}

// Visitors is an exact distinct count (humble uses approx_count_distinct): dense
// user codes make a bitset both cheaper and more accurate than HyperLogLog.
func (s *Store) Visitors(site string, from, to int64) int {
	pv, ok := s.pageviewCode()
	if !ok {
		return 0
	}
	seen, n := newBitset(s.users.n), 0
	et, ui := events.idx["event_type"], events.idx["user_id"]
	for _, sc := range s.scans(events, site, from, to) {
		types, users := sc.p.col(et).u16, sc.p.col(ui).u32
		for i := sc.lo; i < sc.hi; i++ {
			if types[i] == pv && seen.add(users[i]) {
				n++
			}
		}
	}
	return n
}

// Point is one time bucket; Value is a count or an average.
type Point struct {
	Bucket int64 // microseconds since epoch
	Value  float64
}

// VisitorsPerDay is exact daily uniques (one pass per day partition).
func (s *Store) VisitorsPerDay(site string, from, to int64) []Point {
	pv, ok := s.pageviewCode()
	if !ok {
		return nil
	}
	seen := newBitset(s.users.n)
	et, ui := events.idx["event_type"], events.idx["user_id"]
	var out []Point
	for _, sc := range s.scans(events, site, from, to) {
		clear(seen)
		n := 0
		types, users := sc.p.col(et).u16, sc.p.col(ui).u32
		for i := sc.lo; i < sc.hi; i++ {
			if types[i] == pv && seen.add(users[i]) {
				n++
			}
		}
		if n > 0 {
			out = append(out, Point{sc.p.day * usPerDay, float64(n)})
		}
	}
	return out
}

// PageviewsSeries counts pageviews per bucket of bucketUs microseconds.
func (s *Store) PageviewsSeries(site string, from, to, bucketUs int64) []Point {
	pv, ok := s.pageviewCode()
	if !ok {
		return nil
	}
	et := events.idx["event_type"]
	first := floorDiv(from, bucketUs)
	counts := make([]int, floorDiv(to, bucketUs)-first+1)
	for _, sc := range s.scans(events, site, from, to) {
		types, ts := sc.p.col(et).u16, sc.p.col(0).ts
		for i := sc.lo; i < sc.hi; i++ {
			if types[i] == pv {
				counts[ts[i]/bucketUs-first]++
			}
		}
	}
	var out []Point
	for i, c := range counts {
		if c > 0 {
			out = append(out, Point{(first + int64(i)) * bucketUs, float64(c)})
		}
	}
	return out
}

func countInto[T uint16 | uint32](counts []int, codes []T) {
	for _, c := range codes {
		counts[c]++
	}
}

func countIntoIf[T uint16 | uint32](counts []int, codes []T, types []uint16, pv uint16) {
	for i, c := range codes {
		if types[i] == pv {
			counts[c]++
		}
	}
}

func topRows(vals []string, counts []int, n int) []Row {
	total := 0
	rows := make([]Row, 0, 64)
	for code, c := range counts {
		if c > 0 {
			total += c
			rows = append(rows, Row{Key: vals[code], Count: c})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Count != rows[j].Count {
			return rows[i].Count > rows[j].Count
		}
		return rows[i].Key < rows[j].Key
	})
	if len(rows) > n {
		rows = rows[:n]
	}
	for i := range rows {
		rows[i].Percent = math.Round(float64(rows[i].Count)/float64(total)*10000) / 100
	}
	return rows
}

func (s *Store) top(t *table, site, column string, from, to int64, n int) []Row {
	s.mu.RLock()
	vals := s.dictOf(t, column).vals
	s.mu.RUnlock()
	counts := make([]int, len(vals))
	ci := t.idx[column]
	pv, ok := s.pageviewCode()
	if t == events && !ok {
		return nil
	}
	for _, sc := range s.scans(t, site, from, to) {
		d := sc.p.col(ci)
		var types []uint16
		if t == events {
			types = sc.p.col(t.idx["event_type"]).u16[sc.lo:sc.hi]
		}
		switch {
		case d.u16 != nil && types != nil:
			countIntoIf(counts, d.u16[sc.lo:sc.hi], types, pv)
		case d.u32 != nil && types != nil:
			countIntoIf(counts, d.u32[sc.lo:sc.hi], types, pv)
		case d.u16 != nil:
			countInto(counts, d.u16[sc.lo:sc.hi])
		default:
			countInto(counts, d.u32[sc.lo:sc.hi])
		}
	}
	return topRows(vals, counts, n)
}

// TopEvents groups pageviews by an events column.
func (s *Store) TopEvents(site, column string, from, to int64, n int) []Row {
	return s.top(events, site, column, from, to, n)
}

// TopSessions groups sessions by a sessions column.
func (s *Store) TopSessions(site, column string, from, to int64, n int) []Row {
	return s.top(sessions, site, column, from, to, n)
}

// SessionStats aggregates sessions started in range.
type SessionStats struct {
	Sessions, Bounces, Duration, Pageviews int
}

func (s *Store) SessionTotals(site string, from, to int64) SessionStats {
	var st SessionStats
	for _, p := range s.SessionsPerDay(site, from, to) {
		st.Sessions += p.Sessions
		st.Bounces += p.Bounces
		st.Duration += p.Duration
		st.Pageviews += p.Pageviews
	}
	return st
}

// DayStats is SessionStats for one day.
type DayStats struct {
	Day int64 // microseconds since epoch
	SessionStats
}

func (s *Store) SessionsPerDay(site string, from, to int64) []DayStats {
	bi, di, pi := sessions.idx["is_bounce"], sessions.idx["duration"], sessions.idx["pageviews"]
	var out []DayStats
	for _, sc := range s.scans(sessions, site, from, to) {
		st := DayStats{Day: sc.p.day * usPerDay}
		st.Sessions = sc.hi - sc.lo
		for _, v := range sc.p.col(bi).u16[sc.lo:sc.hi] {
			st.Bounces += int(v)
		}
		for _, v := range sc.p.col(di).u32[sc.lo:sc.hi] {
			st.Duration += int(v)
		}
		for _, v := range sc.p.col(pi).u32[sc.lo:sc.hi] {
			st.Pageviews += int(v)
		}
		out = append(out, st)
	}
	return out
}

// Pred is an equality predicate on an events dictionary column.
type Pred struct{ Column, Value string }

// Filtered returns pageviews and exact visitors matching all predicates: a selection
// vector is refined one predicate at a time. A value absent from a dictionary
// matches nothing.
func (s *Store) Filtered(site string, from, to int64, preds ...Pred) (views, visitors int) {
	pv, ok := s.pageviewCode()
	if !ok {
		return 0, 0
	}
	type compiled struct {
		col  int
		code uint32
	}
	var cs []compiled
	s.mu.RLock()
	for _, p := range preds {
		c, ok := s.dictOf(events, p.Column).codes[p.Value]
		if !ok {
			s.mu.RUnlock()
			return 0, 0
		}
		cs = append(cs, compiled{events.idx[p.Column], c})
	}
	s.mu.RUnlock()
	seen := newBitset(s.users.n)
	et, ui := events.idx["event_type"], events.idx["user_id"]
	var sel []int32
	for _, sc := range s.scans(events, site, from, to) {
		sel = sel[:0]
		types := sc.p.col(et).u16
		for i := sc.lo; i < sc.hi; i++ {
			if types[i] == pv {
				sel = append(sel, int32(i))
			}
		}
		for _, c := range cs {
			d := sc.p.col(c.col)
			out := sel[:0]
			if d.u16 != nil {
				code := uint16(c.code)
				for _, i := range sel {
					if d.u16[i] == code {
						out = append(out, i)
					}
				}
			} else {
				for _, i := range sel {
					if d.u32[i] == c.code {
						out = append(out, i)
					}
				}
			}
			sel = out
		}
		users := sc.p.col(ui).u32
		for _, i := range sel {
			views++
			if seen.add(users[i]) {
				visitors++
			}
		}
	}
	return views, visitors
}

// UTMRow is one line of humble's GetUTMCampaigns.
type UTMRow struct {
	Title                       string
	Visitors, Views             int
	AvgDuration, EngagementRate float64
	ViewsPct, VisitorsPct       float64
}

// UTMCampaigns reproduces GetUTMCampaigns, whose SQL is an events-sessions join with
// window functions. It is here to show what one such query costs without an engine.
func (s *Store) UTMCampaigns(site string, from, to int64, limit int) []UTMRow {
	pv, ok := s.pageviewCode()
	if !ok {
		return nil
	}
	// The "join": a dense session-code -> (duration, bounce) array. Sessions last well
	// under a day, so only one extra day of them needs loading.
	type sessInfo struct {
		duration uint32
		bounce   bool
	}
	info := make([]sessInfo, s.sess.n)
	si, di, bi := sessions.idx["session_id"], sessions.idx["duration"], sessions.idx["is_bounce"]
	for _, sc := range s.scans(sessions, site, from-usPerDay, to) {
		ids, dur, bo := sc.p.col(si).u32, sc.p.col(di).u32, sc.p.col(bi).u16
		for i := sc.lo; i < sc.hi; i++ {
			info[ids[i]] = sessInfo{dur[i], bo[i] != 0}
		}
	}
	s.mu.RLock()
	vals := s.dictOf(events, "utm_campaign").vals
	s.mu.RUnlock()
	type agg struct {
		views, bounces, visitors, sessions int
		duration                           int
		seenU, seenS                       bitset
	}
	groups := make([]*agg, len(vals))
	et, ui, ss, ci := events.idx["event_type"], events.idx["user_id"], events.idx["session_id"], events.idx["utm_campaign"]
	for _, sc := range s.scans(events, site, from, to) {
		types, users, sess, camp := sc.p.col(et).u16, sc.p.col(ui).u32, sc.p.col(ss).u32, sc.p.col(ci).u32
		for i := sc.lo; i < sc.hi; i++ {
			if types[i] != pv {
				continue
			}
			g := groups[camp[i]]
			if g == nil {
				g = &agg{seenU: newBitset(s.users.n), seenS: newBitset(s.sess.n)}
				groups[camp[i]] = g
			}
			g.views++
			in := info[sess[i]]
			g.duration += int(in.duration)
			if in.bounce {
				g.bounces++
			}
			if g.seenU.add(users[i]) {
				g.visitors++
			}
			if g.seenS.add(sess[i]) {
				g.sessions++
			}
		}
	}
	var rows []UTMRow
	totalViews, totalVisitors := 0, 0
	for code, g := range groups {
		if g == nil {
			continue
		}
		totalViews += g.views
		totalVisitors += g.visitors
		rows = append(rows, UTMRow{Title: vals[code], Visitors: g.visitors, Views: g.views,
			AvgDuration: float64(g.duration) / float64(g.views), EngagementRate: float64(g.bounces) / float64(g.sessions)})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Views != rows[j].Views {
			return rows[i].Views > rows[j].Views
		}
		return rows[i].Title < rows[j].Title
	})
	for i := range rows {
		rows[i].ViewsPct = math.Round(float64(rows[i].Views)/float64(totalViews)*10000) / 100
		rows[i].VisitorsPct = math.Round(float64(rows[i].Visitors)/float64(totalVisitors)*10000) / 100
	}
	if len(rows) > limit {
		rows = rows[:limit]
	}
	return rows
}
