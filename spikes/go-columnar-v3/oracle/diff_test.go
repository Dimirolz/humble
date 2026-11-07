package oracle

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

var zones = []string{"", "UTC", "America/New_York", "Europe/Berlin", "Asia/Kathmandu", "Australia/Lord_Howe", "Asia/Kolkata", "Pacific/Chatham", "Pacific/Apia", "America/St_Johns", "Africa/Casablanca"}

const m5 = int64(5 * 60_000_000)
const minute = int64(60_000_000)
const hour = 60 * minute
const day = 24 * hour

// Around DST changes of 2025: US Mar 9, EU Mar 30, Lord Howe Apr 6, US Nov 2.
var anchors = []int64{
	time.Date(2025, 3, 9, 0, 0, 0, 0, time.UTC).UnixMicro(),
	time.Date(2025, 3, 30, 0, 0, 0, 0, time.UTC).UnixMicro(),
	time.Date(2025, 4, 5, 12, 0, 0, 0, time.UTC).UnixMicro(),
	time.Date(2025, 11, 2, 0, 0, 0, 0, time.UTC).UnixMicro(),
	time.Date(2024, 12, 31, 12, 0, 0, 0, time.UTC).UnixMicro(), // year end, week across years
}

var strPool = []string{"", "/", "/a", "/a/b", "/b", "/ä/ß", "/日本語", "O'Reilly", `say "hi"`, "%x_y", "a,b", "/A", " spaced ", "/a%"}
var propPool = []string{
	"", "{}", `{"plan":"pro"}`, `{"plan":"free","n":1}`, `{"plan":null}`, `{"n":12}`, `{"n":12.5}`, `{"b":true}`, `{"x":{"y":1}}`, `{"x":[1,2]}`,
	`{"plan":"O'Reilly"}`, `{"a.b":"dot"}`, `{"sp ace":"v"}`, `{"plan":"日本語"}`, `not json`, `{"plan":""}`, `{"plan":"a\"b"}`, `[1,2]`, `"str"`, `{"plan":"x\/y"}`, `{"x": {"y": 1}}`, `{"n":1.0}`,
}
var propKeys = []string{"plan", "n", "b", "x", "a.b", "sp ace", "missing"}

type dataset struct {
	r      *rand.Rand
	anchor int64
	sites  []string
	users  []store.UUID
	stable []store.UUID
	lastTS map[store.UUID]int64
	last   map[store.UUID]store.Event
	cross  []crossing
}

// crossing is a pair of pageviews of one session on both sides of a UTC midnight.
type crossing struct {
	site, a, b string
	ts         int64
}

func newDataset(r *rand.Rand) *dataset {
	d := &dataset{r: r, anchor: anchors[r.IntN(len(anchors))], sites: []string{"s1", "s2", "ü site/../x"}, lastTS: map[store.UUID]int64{}, last: map[store.UUID]store.Event{}}
	nu := 1 + r.IntN(40)
	for i := 0; i < nu; i++ {
		var u store.UUID
		u[0], u[15] = byte(r.IntN(4)), byte(i)
		d.users = append(d.users, u)
		var s store.UUID
		if r.IntN(2) == 0 {
			s[3] = byte(1 + r.IntN(10))
		}
		d.stable = append(d.stable, s)
	}
	return d
}

func (d *dataset) pick(pool []string) string { return pool[d.r.IntN(len(pool))] }

// event is adversarial: ties, gaps exactly at the session timeout, chains across midnights, late events.
func (d *dataset) event() store.Event {
	r := d.r
	i := r.IntN(len(d.users))
	u := d.users[i]
	e := store.Event{Site: d.sites[r.IntN(len(d.sites))], User: u, Stable: d.stable[i]}
	if r.IntN(10) == 0 {
		e.Stable = store.UUID{}
	}
	prev, hadPrev := d.last[u]
	if hadPrev && r.IntN(5) != 0 {
		e.Site = prev.Site // sessions are per (site, user): keep boundaries and ties in one site
	}
	last, ok := d.lastTS[u]
	switch {
	case !ok || r.IntN(6) == 0:
		e.TS = d.anchor + r.Int64N(30)*day - 14*day + r.Int64N(day)
		if r.IntN(3) == 0 { // near a UTC midnight
			e.TS = d.anchor + r.Int64N(10)*day - 5*day + r.Int64N(40*minute) - 20*minute
		}
	default:
		switch r.IntN(7) {
		case 0:
			e.TS = last // exact tie
		case 1:
			e.TS = last + 30*minute // exactly at the limit: same session
		case 2:
			e.TS = last + 30*minute + 1 // just past: new session
		case 3:
			e.TS = last - r.Int64N(2*hour) // late event, may fall into another session or day
		case 4:
			e.TS = last + 29*minute // long chains that outlast a day
		default:
			e.TS = last + r.Int64N(10*minute)
		}
	}
	d.lastTS[u] = e.TS
	e.Strs[store.DimPath] = d.pick(strPool)
	e.Strs[store.DimCountry] = d.pick([]string{"", "US", "DE", "O'Reilly"})
	e.Strs[store.DimBrowser] = d.pick([]string{"Chrome", "Firefox", ""})
	e.Strs[store.DimRefHost] = d.pick(strPool)
	e.Strs[store.DimUTMCampaign] = d.pick([]string{"", "", "", "c1", "c2"})
	if r.IntN(4) == 0 {
		e.Type = store.TypeCustom
		e.Strs[store.DimEventName] = d.pick([]string{"signup", "purchase", "click"})
		e.Strs[store.DimProps] = d.pick(propPool)
	}
	if hadPrev && prev.Site == e.Site && prev.Type == store.TypePageview && e.Type == store.TypePageview &&
		store.DayOf(prev.TS) != store.DayOf(e.TS) && e.TS > prev.TS && e.TS-prev.TS <= 30*minute {
		d.cross = append(d.cross, crossing{e.Site, prev.Strs[store.DimPath], e.Strs[store.DimPath], e.TS})
	}
	d.last[u] = e
	return e
}

func (d *dataset) filter() store.Filter {
	r := d.r
	dim := d.dimension()
	val := func() string {
		if len(dim) > 5 && dim[:5] == "prop:" {
			return d.pick([]string{"pro", "free", "12", "12.5", "true", "", `{"y":1}`, "[1,2]", "O'Reilly", "dot", "v"})
		}
		switch dim {
		case "country":
			return d.pick([]string{"", "US", "DE", "O'Reilly", "ZZ"})
		case "browser":
			return d.pick([]string{"Chrome", "Firefox", ""})
		case "event_name":
			return d.pick([]string{"signup", "purchase", ""})
		case "utm_campaign":
			return d.pick([]string{"", "c1", "c2"})
		}
		return d.pick(strPool)
	}
	switch r.IntN(5) {
	case 0:
		return store.Filter{Dim: dim, Op: "eq", Values: []string{val()}}
	case 1:
		return store.Filter{Dim: dim, Op: "neq", Values: []string{val()}}
	case 2:
		return store.Filter{Dim: dim, Op: "in", Values: []string{val(), val(), val()}}
	case 3:
		return store.Filter{Dim: dim, Op: "contains", Values: []string{runePrefix(val())}}
	}
	v := runePrefix(val())
	return store.Filter{Dim: dim, Op: "prefix", Values: []string{v}}
}

func runePrefix(s string) string {
	x := []rune(s)
	return string(x[:min(len(x), 2)])
}

func (d *dataset) dimension() string {
	r := d.r
	switch r.IntN(10) {
	case 0:
		return "entry_page"
	case 1:
		return "exit_page"
	case 2:
		return "prop:" + d.pick(propKeys)
	case 3:
		return "country"
	case 4:
		return "browser"
	case 5:
		return "event_name"
	case 6:
		return "utm_campaign"
	case 7:
		return "ref_host"
	case 8:
		return store.DimNames[r.IntN(store.NumDims)]
	}
	return "path"
}

func (d *dataset) rangeOf() (int64, int64) {
	r := d.r
	a := d.anchor - 16*day + r.Int64N(32*day)
	switch r.IntN(4) {
	case 0: // day aligned UTC
		a = store.DayOf(a) * day
		return a, a + (1+r.Int64N(14))*day
	case 1: // local midnight in a zone
		z, _ := time.LoadLocation(zones[2+r.IntN(len(zones)-2)])
		t := time.UnixMicro(a).In(z)
		f := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, z)
		return f.UnixMicro(), f.AddDate(0, 0, 1+r.IntN(10)).UnixMicro()
	case 2: // narrow
		return a, a + r.Int64N(2*hour)
	}
	return a, a + r.Int64N(30*day)
}

func (d *dataset) query() store.Query {
	r := d.r
	from, to := d.rangeOf()
	q := store.Query{Site: d.sites[r.IntN(len(d.sites))], From: from, To: to, TZ: zones[r.IntN(len(zones))]}
	for n := r.IntN(4); n > 0; n-- {
		q.Filters = append(q.Filters, d.filter())
	}
	switch r.IntN(5) {
	case 0:
	case 1:
		q.GroupBy = []string{"time:hour", "time:day", "time:week"}[r.IntN(3)]
	default:
		q.GroupBy = d.dimension()
	}
	if r.IntN(3) == 0 {
		q.Metrics = 1 + r.IntN(store.MAll)
	}
	if r.IntN(3) == 0 {
		// The shape rollups answer: whole UTC days, at most one filter, on the group's dimension.
		q.From = q.From - ((q.From%day)+day)%day
		q.To = q.To - ((q.To%day)+day)%day + day
		q.Filters = q.Filters[:min(1, len(q.Filters))]
		if len(q.Filters) == 1 && r.IntN(2) == 0 {
			q.GroupBy = q.Filters[0].Dim
		}
	}
	if q.GroupBy != "" && q.GroupBy[:min(5, len(q.GroupBy))] != "time:" && r.IntN(2) == 0 {
		q.Limit = 1 + r.IntN(5)
		q.OrderBy = d.pick([]string{"", "visitors", "sessions", "events", "pageviews"})
		// keep sort keys requested in the metric set
		if q.Metrics != 0 {
			q.OrderBy = ""
			q.Metrics |= store.MPageviews
		}
	}
	return q
}

func (d *dataset) funnel() store.FunnelQuery {
	r := d.r
	from, to := d.rangeOf()
	q := store.FunnelQuery{Site: d.sites[r.IntN(len(d.sites))], From: from, To: to}
	if len(d.cross) > 0 && r.IntN(2) == 0 {
		// Steps taken on both sides of a midnight: the funnel state must survive the day boundary.
		c := d.cross[r.IntN(len(d.cross))]
		q = store.FunnelQuery{Site: c.site, From: c.ts - 2*day, To: c.ts + 2*day, Steps: []store.FunnelStep{
			{Type: "pageview", Filters: []store.Filter{{Dim: "path", Op: "eq", Values: []string{c.a}}}},
			{Type: "pageview", Filters: []store.Filter{{Dim: "path", Op: "eq", Values: []string{c.b}}}},
		}}
		return q
	}
	if r.IntN(3) == 0 {
		q.Filters = append(q.Filters, d.filter())
	}
	for n := 1 + r.IntN(4); n > 0; n-- {
		s := store.FunnelStep{Type: d.pick([]string{"", "pageview", "custom"})}
		if s.Type == "custom" {
			s.Filters = []store.Filter{{Dim: "event_name", Op: "eq", Values: []string{d.pick([]string{"signup", "purchase", "click"})}}}
		} else {
			s.Filters = []store.Filter{{Dim: "path", Op: d.pick([]string{"eq", "prefix", "contains"}), Values: []string{d.pick(strPool[1:])}}}
		}
		if r.IntN(4) == 0 {
			s.Filters = append(s.Filters, d.filter())
		}
		q.Steps = append(q.Steps, s)
	}
	return q
}

func (d *dataset) retention() store.RetentionQuery {
	r := d.r
	from, to := d.rangeOf()
	q := store.RetentionQuery{Site: d.sites[r.IntN(len(d.sites))], From: from, To: to, TZ: zones[r.IntN(len(zones))]}
	if r.IntN(3) == 0 {
		q.Filters = append(q.Filters, d.filter())
	}
	return q
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		n, _ := strconv.Atoi(v)
		return n
	}
	return def
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

// TestDifferential: random datasets, random states (tail, parts, restarts, rebuilds, deletes),
// random queries; the store and DuckDB must agree exactly on integer results.
func TestDifferential(t *testing.T) {
	seeds := envInt("DIFF_SEEDS", 20)
	start := envInt("DIFF_START", 1)
	perStep := envInt("DIFF_QUERIES", 40)
	var nq, nf, nr, ndiff, nroll int
	for seed := start; seed < start+seeds; seed++ {
		d := newDataset(rand.New(rand.NewPCG(uint64(seed), 99)))
		dir := t.TempDir()
		// Block boundaries and every codec take part: the format must not change any answer.
		store.BlockRows = []int{1, 3, 16, 64, 1 << 16}[seed%5]
		store.DefaultCodec = []store.Codec{store.CodecFixedZstd, store.CodecPacked, store.CodecPackedZstd}[seed%3]
		store.RebuildBufferBytes = []int{512, 1 << 16, 32 << 20}[seed%3]
		s, err := store.Open(dir, store.Options{SegmentBytes: 32 << 10})
		if err != nil {
			t.Fatal(err)
		}
		db, err := Open("")
		if err != nil {
			t.Fatal(err)
		}
		for step := 0; step < 6; step++ {
			evs := make([]store.Event, 1+d.r.IntN(400))
			for i := range evs {
				evs[i] = d.event()
			}
			// Rows tied with what an earlier batch wrote: their order across a compaction boundary matters.
			for i := 0; i < min(5, len(evs)); i++ {
				u := d.users[d.r.IntN(len(d.users))]
				if p, ok := d.last[u]; ok {
					evs[i].User, evs[i].Stable, evs[i].Site, evs[i].TS = u, p.Stable, p.Site, p.TS
				}
			}
			if err := s.Append(evs); err != nil {
				t.Fatal(err)
			}
			if err := db.Append(evs); err != nil {
				t.Fatal(err)
			}
			switch d.r.IntN(8) {
			case 0, 1, 2:
				if err := s.Compact(); err != nil {
					t.Fatal(err)
				}
			case 3:
				s.Close()
				if s, err = store.Open(dir, store.Options{SegmentBytes: 32 << 10}); err != nil {
					t.Fatal(err)
				}
			case 4:
				if err := s.Rebuild(); err != nil {
					t.Fatal(err)
				}
			case 5:
				site := d.sites[d.r.IntN(len(d.sites))]
				if err := s.DeleteSite(site); err != nil {
					t.Fatal(err)
				}
				if err := db.Tombstone(site, 1<<62); err != nil {
					t.Fatal(err)
				}
			case 6:
				cut := store.DayOf(d.anchor) - int64(d.r.IntN(10))
				if err := s.DropBefore("", cut); err != nil {
					t.Fatal(err)
				}
				if err := db.Tombstone("", cut*day); err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Materialize(); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < perStep; i++ {
				q := d.query()
				// Both paths must equal the oracle: rollups where they apply, and the scan always.
				store.UseRollups = false
				scanned, err := s.Query(q)
				store.UseRollups = true
				if err != nil {
					t.Fatalf("seed %d store (scan): %v\n%s", seed, err, js(q))
				}
				hits0 := store.RollupHits.Load()
				got, err := s.Query(q)
				if err != nil {
					t.Fatalf("seed %d store: %v\n%s", seed, err, js(q))
				}
				if store.RollupHits.Load() > hits0 {
					nroll++
				}
				want, err := db.Query(q)
				if err != nil {
					t.Fatalf("seed %d oracle: %v\n%s", seed, err, js(q))
				}
				nq++
				normalize(got)
				normalize(want)
				normalize(scanned)
				if !reflect.DeepEqual(scanned, want) {
					ndiff++
					if ndiff < 6 {
						t.Errorf("seed %d step %d: scan path: query %s\n got %s\nwant %s", seed, step, js(q), js(scanned), js(want))
					}
				}
				if !reflect.DeepEqual(got, want) {
					ndiff++
					if ndiff < 6 {
						t.Errorf("seed %d step %d: query %s\n got %s\nwant %s", seed, step, js(q), js(got), js(want))
					}
				}
				if i%4 == 0 {
					fq := d.funnel()
					g, err := s.Funnel(fq)
					if err != nil {
						t.Fatalf("seed %d store funnel: %v\n%s", seed, err, js(fq))
					}
					w, err := db.Funnel(fq)
					if err != nil {
						t.Fatalf("seed %d oracle funnel: %v\n%s", seed, err, js(fq))
					}
					nf++
					if !reflect.DeepEqual(g, w) {
						ndiff++
						if ndiff < 6 {
							t.Errorf("seed %d step %d: funnel %s\n got %v\nwant %v", seed, step, js(fq), g, w)
						}
					}
				}
				if i%8 == 0 {
					rq := d.retention()
					g, err := s.Retention(rq)
					if err != nil {
						t.Fatalf("seed %d store retention: %v\n%s", seed, err, js(rq))
					}
					w, err := db.Retention(rq)
					if err != nil {
						t.Fatalf("seed %d oracle retention: %v\n%s", seed, err, js(rq))
					}
					nr++
					if !reflect.DeepEqual(g, w) {
						ndiff++
						if ndiff < 6 {
							t.Errorf("seed %d step %d: retention %s\n got %v\nwant %v", seed, step, js(rq), g, w)
						}
					}
				}
			}
			if ndiff >= 6 {
				t.Fatalf("stopping after %d differences", ndiff)
			}
		}
		s.Close()
		db.Close()
	}
	t.Logf("compared %d queries (%d through rollups), %d funnels, %d retention; %d differences", nq, nroll, nf, nr, ndiff)
	if nq > 200 && nroll*20 < nq {
		t.Errorf("only %d of %d queries reached a rollup: the differential is not exercising them", nroll, nq)
	}
}

// normalize zeroes the display-only key of time buckets.
func normalize(rows []store.Row) {
	for i := range rows {
		if rows[i].Bucket != 0 {
			rows[i].Key = ""
		}
	}
}

var _ = fmt.Sprint

// TestPreviousRange: Go's calendar arithmetic against ICU's, the same as the bucket check does.
func TestPreviousRange(t *testing.T) {
	db, err := Open("")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r := rand.New(rand.NewPCG(7, 7))
	for i := 0; i < 500; i++ {
		tz := zones[2+r.IntN(len(zones)-2)]
		z, _ := time.LoadLocation(tz)
		days := 1 + r.IntN(40)
		f := time.Date(2025, 1, 1, 0, 0, 0, 0, z).AddDate(0, 0, r.IntN(330))
		if h, m, _ := f.Clock(); h != 0 || m != 0 {
			continue // the zone has no such midnight that day
		}
		to := f.AddDate(0, 0, days)
		if h, m, _ := to.Clock(); h != 0 || m != 0 {
			continue
		}
		pf, pt, err := store.PreviousRange(f.UnixMicro(), to.UnixMicro(), tz)
		if err != nil {
			t.Fatal(err)
		}
		var want int64
		q := fmt.Sprintf(`SELECT epoch_us((timezone(%s, make_timestamp(%d)::TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL %d DAY) AT TIME ZONE %s)`, lit(tz), f.UnixMicro(), days, lit(tz))
		if err := db.SQL.QueryRow(q).Scan(&want); err != nil {
			t.Fatal(err)
		}
		if pf != want || pt != f.UnixMicro() {
			t.Fatalf("%s %s +%dd: previous from %d, ICU says %d", tz, f, days, pf, want)
		}
	}
}
