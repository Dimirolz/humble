// Copied from go-columnar-v3/gen with three changes for the serverless spike (marked CF):
// no session crosses UTC midnight (sessions are truncated at the end of their day), no stable ids
// (a cookieless tracker has none), and Linux carries no OS version (its UA has none).
//
// Package gen deterministically generates a synthetic humble event stream: fixed seed, one RNG per
// (site, day), streamed day by day in arrival order. Adapted from the v1 spike, with time zones and
// DST inside the range, custom events with JSON properties, stable ids for retention, late arrivals.
package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"sort"
	"strconv"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

type Site struct {
	ID, Host, TZ string
	Share        float64
}

// The range covers the US and EU spring-forward changes and Lord Howe's 30-minute fall-back.
var Sites = []Site{
	{"site-a", "a.example.com", "America/New_York", 0.60},
	{"site-b", "b.example.com", "Europe/Berlin", 0.25},
	{"site-c", "c.example.com", "Asia/Kathmandu", 0.10},
	{"site-d", "d.example.com", "Australia/Lord_Howe", 0.05},
}

const Days = 42
const Seed = 20250301

var Start = time.Date(2025, 3, 1, 0, 0, 0, 0, time.UTC)

type weighted struct {
	vals []string
	cdf  []float64
}

func (w *weighted) pick(r *rand.Rand) string {
	return w.vals[sort.SearchFloat64s(w.cdf, r.Float64()*w.cdf[len(w.cdf)-1])]
}

func newWeighted(vals []string, weights []float64) *weighted {
	cdf := make([]float64, len(vals))
	sum := 0.0
	for i, x := range weights {
		sum += x
		cdf[i] = sum
	}
	return &weighted{vals, cdf}
}

func zipf(vals []string, s float64) *weighted {
	w := make([]float64, len(vals))
	for i := range w {
		w[i] = 1 / math.Pow(float64(i+1), s)
	}
	return newWeighted(vals, w)
}

func names(n int, f func(i int) string) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = f(i)
	}
	return out
}

var (
	paths = zipf(names(2000, func(i int) string {
		switch {
		case i == 0:
			return "/"
		case i < 20:
			return fmt.Sprintf("/section-%d", i)
		case i < 500:
			return fmt.Sprintf("/blog/%d/some-reasonably-long-article-slug-%d", 2000+i%25, i)
		default:
			return fmt.Sprintf("/docs/guide/%d/page-%d", i%40, i)
		}
	}), 1.1)
	refHosts = zipf(names(200, func(i int) string {
		known := []string{"google.com", "twitter.com", "github.com", "reddit.com", "bing.com", "duckduckgo.com", "linkedin.com", "news.ycombinator.com"}
		if i < len(known) {
			return known[i]
		}
		return fmt.Sprintf("referrer-%d.example.org", i)
	}), 1.2)
	refPaths = zipf(names(300, func(i int) string { return fmt.Sprintf("/thread/%d", i) }), 1.0)

	countryList = []string{"US", "DE", "GB", "FR", "IN", "CA", "BR", "NL", "RU", "PL", "ES", "IT", "AU", "SE", "JP", "UA", "TR", "MX", "ID", "AR",
		"CH", "AT", "BE", "CZ", "DK", "FI", "NO", "PT", "RO", "GR", "HU", "IE", "IL", "KR", "CN", "SG", "ZA", "NG", "EG", "VN",
		"TH", "PH", "MY", "PK", "BD", "CO", "CL", "PE", "NZ", "SK", "BG", "HR", "RS", "LT", "LV", "EE", "KZ", "GE", "AM", "MA"}
	countries = zipf(countryList, 1.0)
	cities    = zipf(names(400, func(i int) string { return fmt.Sprintf("City %d", i) }), 0.9)

	oses     = newWeighted([]string{"Windows", "Android", "iOS", "macOS", "Linux", "ChromeOS"}, []float64{36, 30, 16, 12, 5, 1})
	osVers   = zipf(names(30, func(i int) string { return fmt.Sprintf("%d.%d", 10+i/3, i%3) }), 1.2)
	browsers = newWeighted([]string{"Chrome", "Safari", "Edge", "Firefox", "Samsung Internet", "Opera", "Brave", "Yandex"}, []float64{58, 19, 8, 6, 4, 3, 1, 1})
	brVers   = zipf(names(60, func(i int) string { return fmt.Sprintf("%d.0.%d", 130-i/2, i%2) }), 1.3)
	screens  = newWeighted([]string{"desktop", "mobile", "tablet"}, []float64{58, 37, 5})

	sessLens = newWeighted([]string{"1", "2", "3", "4", "5", "6", "7", "8", "9", "10"}, []float64{45, 20, 12, 8, 5, 3, 3, 2, 1, 1})

	utmMedium   = zipf([]string{"cpc", "email", "social", "referral", "display", "affiliate"}, 1)
	utmSource   = zipf(names(12, func(i int) string { return fmt.Sprintf("source-%d", i) }), 1)
	utmCampaign = zipf(names(30, func(i int) string { return fmt.Sprintf("campaign-%d", i) }), 1)
	utmContent  = zipf(names(15, func(i int) string { return fmt.Sprintf("content-%d", i) }), 1)
	utmTerm     = zipf(names(20, func(i int) string { return fmt.Sprintf("term-%d", i) }), 1)

	hours = func() *weighted {
		w := make([]float64, 24)
		for i := range w {
			w[i] = 1.2 + math.Sin(float64(i-8)/24*2*math.Pi)
		}
		return newWeighted(names(24, func(i int) string { return fmt.Sprint(i) }), w)
	}()

	eventNames = newWeighted([]string{"click", "signup", "purchase", "video_play", "download"}, []float64{50, 10, 5, 25, 10})
	plans      = []string{"free", "pro", "team", "enterprise"}
)

// FilterCountry and FilterPath are the benchmark's filtered-query values.
func FilterCountry() string { return countryList[1] }
func FilterPath() string    { return paths.vals[3] }

// TopPath returns the i-th most popular path.
func TopPath(i int) string { return paths.vals[i] }

func dayWeight(day int) float64 {
	wd := Start.AddDate(0, 0, day).Weekday()
	if wd == time.Saturday || wd == time.Sunday {
		return 0.7
	}
	return 1
}

func mix(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

func uuidFrom(a, b uint64) store.UUID {
	var u store.UUID
	binary.BigEndian.PutUint64(u[:8], mix(a))
	binary.BigEndian.PutUint64(u[8:], mix(b^0xabcdef))
	u[6] = u[6]&0x0f | 0x40
	u[8] = u[8]&0x3f | 0x80
	return u
}

type arriving struct {
	e       store.Event
	arrival int64
}

// genDay generates the visits a site starts on a day. user_id rotates daily like humble's salted
// hash; about 35% of a day's visitors carry a stable id (a login or first-party cookie), drawn from
// a pool that drifts over the weeks so cohorts decay.
func genDay(rows, siteIdx, day int) []arriving {
	site := Sites[siteIdx]
	total := 0.0
	for d := 0; d < Days; d++ {
		total += dayWeight(d)
	}
	quota := int(float64(rows) * site.Share * dayWeight(day) / total)
	r := rand.New(rand.NewPCG(Seed, uint64(siteIdx)<<32|uint64(day)))
	key := uint64(Seed) ^ uint64(siteIdx)<<48 ^ uint64(day)<<32
	users := max(quota/3, 1)
	poolStep := max(users/2, 1) // pool of stable ids drifts by a half per week
	week := day / 7

	dayStart := Start.AddDate(0, 0, day)
	dayEnd := dayStart.AddDate(0, 0, 1).UnixMicro() // CF
	out := make([]arriving, 0, quota+quota/8+16)
	pvs := 0
	for pvs < quota {
		userIdx := uint64(r.IntN(users))
		userID := uuidFrom(mix(key)+userIdx, mix(key+1)+userIdx)
		ur := rand.New(rand.NewPCG(key, userIdx)) // a user's device and location are stable
		base := store.Event{Site: site.ID, User: userID}
		base.Strs[store.DimHost] = site.Host
		base.Strs[store.DimCountry] = countries.pick(ur)
		base.Strs[store.DimCity] = cities.pick(ur)
		base.Strs[store.DimDevice] = screens.pick(ur)
		base.Strs[store.DimOS] = oses.pick(ur)
		base.Strs[store.DimOSVersion] = osVers.pick(ur)
		base.Strs[store.DimBrowser] = browsers.pick(ur)
		base.Strs[store.DimBrowserVersion] = brVers.pick(ur)
		if ur.Float64() < 0.35 {
			idx := uint64(week*poolStep + ur.IntN(2*poolStep))
			_ = uuidFrom(uint64(siteIdx)<<40^idx, idx+77) // CF: no stable ids (kept the draw, so the RNG stream is unchanged)
		}
		if base.Strs[store.DimOS] == "Linux" {
			base.Strs[store.DimOSVersion] = "" // CF: a Linux UA has no OS version
		}
		var utm [5]string
		if r.Float64() < 0.06 {
			utm[0], utm[1], utm[2] = utmMedium.pick(r), utmSource.pick(r), utmCampaign.pick(r)
			if r.Float64() < 0.3 {
				utm[3], utm[4] = utmContent.pick(r), utmTerm.pick(r)
			}
		}
		var hour int
		fmt.Sscan(hours.pick(r), &hour)
		ts := dayStart.Add(time.Duration(hour)*time.Hour + time.Duration(r.Int64N(int64(time.Hour)/1000))*time.Microsecond)

		var n int
		fmt.Sscan(sessLens.pick(r), &n)
		for i := 0; i < n; i++ {
			if i > 0 {
				ts = ts.Add(time.Duration(5+min(r.ExpFloat64()*40, 600)) * time.Second).Add(time.Duration(r.IntN(1e6)) * time.Microsecond)
			}
			if ts.UnixMicro() >= dayEnd {
				break // CF: the session ends at midnight
			}
			e := base
			e.Type = store.TypePageview
			e.TS = ts.UnixMicro()
			e.Strs[store.DimPath] = paths.pick(r)
			if i == 0 {
				if r.Float64() > 0.45 {
					e.Strs[store.DimRefHost] = refHosts.pick(r)
					e.Strs[store.DimRefPath] = "/"
					if r.Float64() < 0.3 {
						e.Strs[store.DimRefPath] = refPaths.pick(r)
					}
				}
				e.Strs[store.DimUTMMedium], e.Strs[store.DimUTMSource], e.Strs[store.DimUTMCampaign] = utm[0], utm[1], utm[2]
				e.Strs[store.DimUTMContent], e.Strs[store.DimUTMTerm] = utm[3], utm[4]
			}
			arr := e.TS
			if r.Float64() < 0.01 { // late client: up to 6 hours in the queue, can cross midnight
				arr += r.Int64N(6 * 3600_000_000)
			}
			out = append(out, arriving{e, arr})
			pvs++
			if r.Float64() < 0.12 {
				ce := base
				if e.TS+4_000_001 >= dayEnd {
					continue // CF: the custom event would land after midnight
				}
				ce.Type = store.TypeCustom
				ce.TS = e.TS + r.Int64N(4_000_000) + 1
				ce.Strs[store.DimPath] = e.Strs[store.DimPath]
				name := eventNames.pick(r)
				ce.Strs[store.DimEventName] = name
				switch name {
				case "purchase":
					ce.Strs[store.DimProps] = fmt.Sprintf(`{"plan":%q,"amount":%d,"trial":%v}`, plans[r.IntN(len(plans))], 5+r.IntN(200), r.IntN(2) == 0)
				case "signup":
					ce.Strs[store.DimProps] = fmt.Sprintf(`{"plan":%q}`, plans[r.IntN(len(plans))])
				case "video_play":
					ce.Strs[store.DimProps] = fmt.Sprintf(`{"video":"v%d","sec":%d}`, r.IntN(40), r.IntN(600))
				}
				out = append(out, arriving{ce, ce.TS})
			}
		}
	}
	return out
}

// Walk calls fn with batches of events in arrival order, one UTC day of arrivals at a time, in order
// across all sites. Sessions cross midnight; late events arrive in a later batch than their TS.
// The slice is reused; fn must not keep it.
func Walk(rows int, fn0 func(batch []store.Event) error) error {
	fn := fn0
	// The high-cardinality case of the spike: every pageview gets one of N paths, uniformly.
	if n, _ := strconv.Atoi(os.Getenv("HSTORE_HIGHCARD_PATHS")); n > 0 {
		fn = func(batch []store.Event) error {
			for i := range batch {
				x := mix(uint64(batch[i].TS)^uint64(batch[i].User[0])<<32) % uint64(n)
				batch[i].Strs[store.DimPath] = "/hc/" + strconv.FormatUint(x, 10)
			}
			return fn0(batch)
		}
	}
	var carry []arriving
	var out []store.Event
	for d := 0; d < Days; d++ {
		var evs []arriving
		evs = append(evs, carry...)
		for s := range Sites {
			evs = append(evs, genDay(rows, s, d)...)
		}
		sort.SliceStable(evs, func(i, j int) bool { return evs[i].arrival < evs[j].arrival })
		end := Start.AddDate(0, 0, d+1).UnixMicro()
		cut := sort.Search(len(evs), func(i int) bool { return evs[i].arrival >= end })
		if d == Days-1 {
			cut = len(evs)
		}
		carry = append(carry[:0], evs[cut:]...)
		out = out[:0]
		for i := range evs[:cut] {
			out = append(out, evs[i].e)
		}
		if err := fn(out); err != nil {
			return err
		}
	}
	return nil
}

// SiteTZ returns a generated site's time zone.
func SiteTZ(id string) string {
	for _, s := range Sites {
		if s.ID == id {
			return s.TZ
		}
	}
	return "UTC"
}
