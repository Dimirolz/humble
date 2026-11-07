// Package benchq defines the benchmark's query set once, for both engines.
package benchq

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime/metrics"
	"slices"
	"strings"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/gen"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

// Engine is what both stores answer.
type Engine interface {
	Query(store.Query) ([]store.Row, error)
	Funnel(store.FunnelQuery) ([]int64, error)
	Retention(store.RetentionQuery) ([]store.RetentionCell, error)
	Realtime(site string, now int64) (int64, error)
}

// Spec is one named benchmark query; Run returns a result that both engines must match exactly.
type Spec struct {
	Name string
	Run  func(Engine) (any, error)
}

const Site = "site-a"

func rangeOf(days int) (int64, int64) {
	loc, err := time.LoadLocation(gen.SiteTZ(Site))
	if err != nil {
		panic(err)
	}
	end := time.Date(2025, 4, 12, 0, 0, 0, 0, loc)
	return end.AddDate(0, 0, -days).UnixMicro(), end.UnixMicro()
}

func eq(d, v string) store.Filter   { return store.Filter{Dim: d, Op: "eq", Values: []string{v}} }
func neq(d, v string) store.Filter  { return store.Filter{Dim: d, Op: "neq", Values: []string{v}} }
func cont(d, v string) store.Filter { return store.Filter{Dim: d, Op: "contains", Values: []string{v}} }
func pre(d, v string) store.Filter  { return store.Filter{Dim: d, Op: "prefix", Values: []string{v}} }

// Dashboard is the configuration of a dashboard: adding a breakdown is one line here.
var Dashboard = []struct {
	Name, Group string
	Filters     []store.Filter
	Limit       int
}{
	{"totals", "", nil, 0},
	{"series_hour", "time:hour", nil, 0},
	{"series_day", "time:day", nil, 0},
	{"series_week", "time:week", nil, 0},
	{"top_pages", "path", nil, 10},
	{"top_referrers", "ref_host", []store.Filter{neq("ref_host", "")}, 10},
	{"top_countries", "country", nil, 10},
	{"top_cities", "city", nil, 10},
	{"top_browsers", "browser", nil, 10},
	{"top_os", "os", nil, 10},
	{"top_devices", "device", nil, 10},
	{"utm_medium", "utm_medium", []store.Filter{neq("utm_medium", "")}, 10},
	{"utm_source", "utm_source", []store.Filter{neq("utm_source", "")}, 10},
	{"utm_campaign", "utm_campaign", []store.Filter{neq("utm_campaign", "")}, 10},
	{"entry_pages", "entry_page", nil, 10},
	{"exit_pages", "exit_page", nil, 10},
	{"filter_country_path", "city", []store.Filter{eq("country", gen.FilterCountry()), eq("path", gen.FilterPath())}, 10},
	{"filter_contains", "browser", []store.Filter{cont("path", "blog"), pre("ref_host", "git")}, 10},
	{"filter_entry", "path", []store.Filter{eq("entry_page", "/")}, 10},
	{"events_by_name", "event_name", []store.Filter{neq("event_name", "")}, 10},
	{"prop_plan", "prop:plan", []store.Filter{eq("event_name", "purchase")}, 10},
}

// Specs is the full set: each dashboard entry and each analysis, over 7 and 30 days.
func Specs() []Spec {
	var out []Spec
	for _, days := range []int{7, 30} {
		from, to := rangeOf(days)
		suffix := fmt.Sprintf("/%dd", days)
		for _, d := range Dashboard {
			q := store.Query{Site: Site, From: from, To: to, TZ: gen.SiteTZ(Site), GroupBy: d.Group, Filters: d.Filters, Limit: d.Limit}
			if strings.HasPrefix(d.Name, "events") || strings.HasPrefix(d.Name, "prop") {
				q.OrderBy = "events"
			}
			out = append(out, Spec{d.Name + suffix, func(e Engine) (any, error) { return e.Query(q) }})
		}
		cq := store.Query{Site: Site, From: from, To: to, TZ: gen.SiteTZ(Site)}
		pf, pt, err := store.PreviousRange(from, to, cq.TZ)
		if err != nil {
			panic(err)
		}
		pq := cq
		pq.From, pq.To = pf, pt
		out = append(out, Spec{"compare" + suffix, func(e Engine) (any, error) {
			a, err := e.Query(cq)
			if err != nil {
				return nil, err
			}
			b, err := e.Query(pq)
			return [][]store.Row{a, b}, err
		}})
		fq := store.FunnelQuery{Site: Site, From: from, To: to, Steps: []store.FunnelStep{
			{Type: "pageview", Filters: []store.Filter{eq("path", "/")}},
			{Type: "pageview", Filters: []store.Filter{pre("path", "/section")}},
			{Type: "custom", Filters: []store.Filter{eq("event_name", "signup")}},
		}}
		out = append(out, Spec{"funnel_3" + suffix, func(e Engine) (any, error) { return e.Funnel(fq) }})
		rq := store.RetentionQuery{Site: Site, From: from, To: to, TZ: gen.SiteTZ(Site)}
		out = append(out, Spec{"retention" + suffix, func(e Engine) (any, error) { return e.Retention(rq) }})
	}
	_, to := rangeOf(1)
	now := to - 3600_000_000*5
	out = append(out, Spec{"realtime", func(e Engine) (any, error) { return e.Realtime(Site, now) }})
	return out
}

// RandomSpecs generates seeded random queries over the generated data, for exact comparison at size.
func RandomSpecs(n int, seed uint64) []Spec {
	r := rand.New(rand.NewPCG(seed, 123))
	dims := []string{"path", "ref_host", "country", "city", "os", "browser", "device", "utm_campaign", "utm_source", "event_name", "entry_page", "exit_page", "prop:plan", "prop:video"}
	val := func(d string) string {
		switch d {
		case "path", "entry_page", "exit_page":
			return gen.TopPath(r.IntN(40))
		case "country":
			return []string{"US", "DE", "GB", "FR", "IN"}[r.IntN(5)]
		case "browser":
			return []string{"Chrome", "Safari", "Firefox"}[r.IntN(3)]
		case "device":
			return []string{"mobile", "desktop"}[r.IntN(2)]
		case "event_name":
			return []string{"signup", "purchase", "click"}[r.IntN(3)]
		case "prop:plan":
			return []string{"free", "pro", "team"}[r.IntN(3)]
		case "os":
			return []string{"Windows", "iOS", "Linux"}[r.IntN(3)]
		}
		return ""
	}
	zones := []string{"America/New_York", "Europe/Berlin", "Asia/Kathmandu", "Australia/Lord_Howe", "UTC", "Pacific/Apia"}
	var out []Spec
	for i := 0; i < n; i++ {
		site := gen.Sites[r.IntN(len(gen.Sites))].ID
		a := gen.Start.UnixMicro() + r.Int64N(35)*86400_000_000 + r.Int64N(86400_000_000)
		q := store.Query{Site: site, From: a, To: a + (1+r.Int64N(14))*86400_000_000, TZ: zones[r.IntN(len(zones))]}
		for k := r.IntN(3); k > 0; k-- {
			d := dims[r.IntN(len(dims))]
			op := []string{"eq", "neq", "contains", "prefix"}[r.IntN(4)]
			q.Filters = append(q.Filters, store.Filter{Dim: d, Op: op, Values: []string{val(d)}})
		}
		switch r.IntN(4) {
		case 0:
			q.GroupBy = []string{"time:hour", "time:day", "time:week"}[r.IntN(3)]
		case 1:
		default:
			q.GroupBy = dims[r.IntN(len(dims))]
		}
		out = append(out, Spec{fmt.Sprintf("random/%d", i), func(e Engine) (any, error) { return e.Query(q) }})
	}
	return out
}

func pct(xs []float64, p float64) float64 {
	s := slices.Clone(xs)
	slices.Sort(s)
	return s[min(int(float64(len(s))*p), len(s)-1)]
}

// RunAll measures every spec: one cold run (kept apart), then warm runs, with results collected from
// the cold run into results for cross-engine comparison.
func RunAll(e Engine, runs int) (map[string]any, error) {
	specs := Specs()
	res := map[string]any{}
	timings := map[string][2]float64{}
	var coldTotal float64
	for _, s := range specs {
		t0 := time.Now()
		v, err := s.Run(e)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", s.Name, err)
		}
		coldTotal += ms(t0)
		res["q:"+s.Name] = v
	}
	for _, s := range specs {
		xs := make([]float64, 0, runs)
		for i := 0; i < runs; i++ {
			t0 := time.Now()
			if _, err := s.Run(e); err != nil {
				return nil, fmt.Errorf("%s: %w", s.Name, err)
			}
			xs = append(xs, ms(t0))
		}
		timings[s.Name] = [2]float64{pct(xs, 0.5), pct(xs, 0.95)}
	}
	randoms := RandomSpecs(RandomN(), 2025)
	if NoRandom {
		randoms = nil
	}
	for _, s := range randoms {
		v, err := s.Run(e)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", s.Name, err)
		}
		res["q:"+s.Name] = v
	}
	return map[string]any{"results": res, "timings": timings, "cold_all_ms": coldTotal}, nil
}

func RandomN() int { return 300 }

// NoRandom skips the random queries of RunAll (profiling the dashboard alone).
var NoRandom bool

// MemReport separates resident memory (anonymous vs file-backed) from the Go heap and the GC's CPU
// share. Page cache is not part of any RSS number here: the store reads files with pread.
func MemReport() map[string]any {
	names := []string{"/memory/classes/heap/objects:bytes", "/memory/classes/total:bytes", "/memory/classes/heap/released:bytes",
		"/cpu/classes/gc/total:cpu-seconds", "/cpu/classes/total:cpu-seconds", "/gc/cycles/total:gc-cycles"}
	ss := make([]metrics.Sample, len(names))
	for i, n := range names {
		ss[i].Name = n
	}
	metrics.Read(ss)
	mib := func(i int) float64 { return float64(ss[i].Value.Uint64()) / (1 << 20) }
	return map[string]any{
		"rss_warm_mib": RSSMiB("VmRSS"), "peak_rss_mib": RSSMiB("VmHWM"), "rss_anon_mib": RSSMiB("RssAnon"), "rss_file_mib": RSSMiB("RssFile"),
		"go_heap_mib": mib(0), "go_total_mib": mib(1), "go_released_mib": mib(2),
		"gc_cpu_share": ss[3].Value.Float64() / max(ss[4].Value.Float64(), 1e-9), "gc_cycles": ss[5].Value.Uint64(),
	}
}

func ms(t time.Time) float64 { return float64(time.Since(t).Microseconds()) / 1000 }

// RSSMiB reads VmRSS or VmHWM of this process.
func RSSMiB(field string) float64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, field+":") {
			var kb float64
			fmt.Sscan(strings.TrimSpace(strings.TrimPrefix(l, field+":")), &kb)
			return kb / 1024
		}
	}
	return 0
}

// Emit writes a JSON object to a file.
func Emit(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return os.WriteFile(path, b, 0o644)
}

// MicroBatch is a live flush: nEvents pageviews on the newest day of the benchmark site, with new
// user ids per batch, so no compacted day but the last is touched.
func MicroBatch(batch, nEvents int) []store.Event {
	r := rand.New(rand.NewPCG(gen.Seed+1, uint64(batch)))
	base := gen.Start.AddDate(0, 0, gen.Days-1).Add(23 * time.Hour).UnixMicro()
	out := make([]store.Event, nEvents)
	for i := range out {
		e := &out[i]
		e.Site = Site
		e.TS = base + int64(batch)*1_000_000 + r.Int64N(1_000_000)
		e.User[0] = 0xEE
		e.User[1] = byte(batch)
		e.User[2] = byte(batch >> 8)
		e.User[3] = byte(i % 256)
		e.User[4] = byte(i >> 8)
		e.Strs[store.DimHost] = "a.example.com"
		e.Strs[store.DimPath] = gen.TopPath(r.IntN(100))
		e.Strs[store.DimCountry] = "US"
		e.Strs[store.DimBrowser] = "Chrome"
		e.Strs[store.DimOS] = "Linux"
		e.Strs[store.DimDevice] = "desktop"
	}
	return out
}
