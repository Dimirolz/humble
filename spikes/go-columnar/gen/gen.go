// Package gen deterministically generates a synthetic humble dataset. Every
// (site, day) has its own seeded RNG, so the data is identical whichever order
// it is walked in and only one day needs to be held in memory.
package gen

import (
	"encoding/binary"
	"fmt"
	"math"
	"math/rand/v2"
	"sort"
	"time"
)

type UUID = [16]byte

// Event mirrors models.Event in humble (same columns as the events table).
type Event struct {
	EventType        string
	UserID           UUID
	SiteID           string
	SessionID        UUID
	Timestamp        time.Time
	Pathname         string
	Hostname         string
	Country          string
	City             string
	ReferrerHostname string
	ReferrerPathname string
	OS               string
	OSVersion        string
	Browser          string
	BrowserVersion   string
	ScreenType       string
	Properties       string
	UTMMedium        string
	UTMSource        string
	UTMCampaign      string
	UTMContent       string
	UTMTerm          string
}

// Session mirrors models.Session (same columns as the sessions table), in its
// final state: humble UPDATEs it in place, here the last UPDATE has been applied.
type Session struct {
	SessionID      UUID
	Hostname       string
	Duration       uint32
	Start          time.Time
	Pageviews      uint32
	IsBounce       bool
	EntryPage      string
	ExitPage       string
	SiteID         string
	UserID         UUID
	Country        string
	City           string
	ScreenType     string
	UTMMedium      string
	UTMSource      string
	UTMCampaign    string
	UTMContent     string
	UTMTerm        string
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
}

// Update is one humble flushUpdatedSessions row.
type Update struct {
	SessionID UUID
	ExitPage  string
	Timestamp time.Time
}

type Site struct {
	ID, Host string
	Share    float64
}

var Sites = []Site{
	{"site-a", "a.example.com", 0.60},
	{"site-b", "b.example.com", 0.25},
	{"site-c", "c.example.com", 0.10},
	{"site-d", "d.example.com", 0.05},
}

const Days = 30
const Seed = 20250101

var Start = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

// Query targets used by the benchmark.
const BenchSite = "site-a"

// weighted is a categorical distribution.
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
)

// FilterCountry and FilterPath are the filtered-query predicates.
func FilterCountry() string { return countryList[1] }
func FilterPath() string    { return paths.vals[3] }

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

func uuidFrom(a, b uint64) UUID {
	var u UUID
	binary.BigEndian.PutUint64(u[:8], mix(a))
	binary.BigEndian.PutUint64(u[8:], mix(b^0xabcdef))
	u[6] = u[6]&0x0f | 0x40
	u[8] = u[8]&0x3f | 0x80
	return u
}

// genDay generates the sessions started by a site on a day, with their events.
// Like humble, a visitor's user_id rotates daily (salted hash).
func genDay(rows, siteIdx, day int) ([]Event, []Session) {
	site := Sites[siteIdx]
	total := 0.0
	for d := 0; d < Days; d++ {
		total += dayWeight(d)
	}
	quota := int(float64(rows) * site.Share * dayWeight(day) / total)
	r := rand.New(rand.NewPCG(Seed, uint64(siteIdx)<<32|uint64(day)))
	key := Seed ^ uint64(siteIdx)<<48 ^ uint64(day)<<32
	users := max(quota/3, 1)

	events := make([]Event, 0, quota+10)
	sessions := make([]Session, 0, quota/2)
	dayStart := Start.AddDate(0, 0, day)
	var seq uint64
	for len(events) < quota {
		seq++
		userIdx := uint64(r.IntN(users))
		userID := uuidFrom(mix(key)+userIdx, mix(key+1)+userIdx)
		ur := rand.New(rand.NewPCG(key, userIdx)) // a user's device and location are stable
		s := Session{
			SessionID:      uuidFrom(mix(key+2)+seq, mix(key+3)+seq),
			Hostname:       site.Host,
			SiteID:         site.ID,
			UserID:         userID,
			Country:        countries.pick(ur),
			City:           cities.pick(ur),
			ScreenType:     screens.pick(ur),
			OS:             oses.pick(ur),
			OSVersion:      osVers.pick(ur),
			Browser:        browsers.pick(ur),
			BrowserVersion: brVers.pick(ur),
		}
		if r.Float64() < 0.06 {
			s.UTMMedium, s.UTMSource, s.UTMCampaign = utmMedium.pick(r), utmSource.pick(r), utmCampaign.pick(r)
			if r.Float64() < 0.3 {
				s.UTMContent, s.UTMTerm = utmContent.pick(r), utmTerm.pick(r)
			}
		}
		var hour int
		fmt.Sscan(hours.pick(r), &hour)
		ts := dayStart.Add(time.Duration(hour)*time.Hour + time.Duration(r.Int64N(int64(time.Hour)/1000))*time.Microsecond)
		s.Start = ts

		var n int
		fmt.Sscan(sessLens.pick(r), &n)
		for i := 0; i < n; i++ {
			if i > 0 {
				ts = ts.Add(time.Duration(5+min(r.ExpFloat64()*40, 600)) * time.Second).Add(time.Duration(r.IntN(1e6)) * time.Microsecond)
			}
			path := paths.pick(r)
			e := Event{EventType: "pageview", UserID: userID, SiteID: site.ID, SessionID: s.SessionID, Timestamp: ts,
				Pathname: path, Hostname: site.Host, Country: s.Country, City: s.City, OS: s.OS, OSVersion: s.OSVersion,
				Browser: s.Browser, BrowserVersion: s.BrowserVersion, ScreenType: s.ScreenType}
			if i == 0 {
				// Internal navigation carries no external referrer; UTM is on the landing URL only.
				s.EntryPage = path
				if r.Float64() > 0.45 {
					e.ReferrerHostname = refHosts.pick(r)
					e.ReferrerPathname = "/"
					if r.Float64() < 0.3 {
						e.ReferrerPathname = refPaths.pick(r)
					}
				}
				e.UTMMedium, e.UTMSource, e.UTMCampaign, e.UTMContent, e.UTMTerm = s.UTMMedium, s.UTMSource, s.UTMCampaign, s.UTMContent, s.UTMTerm
			}
			events = append(events, e)
			s.ExitPage = path
		}
		s.Pageviews = uint32(n)
		s.IsBounce = n == 1
		s.Duration = uint32(ts.Sub(s.Start) / time.Second)
		sessions = append(sessions, s)
	}
	return events, sessions
}

type Order string

const (
	// Arrival: chronological across sites, what a live server produces.
	Arrival Order = "arrival"
	// SiteSorted: by (site, timestamp), best case for zone maps.
	SiteSorted Order = "sorted"
)

// Walk calls fn with batches (one day, or one site-day) ordered as requested.
func Walk(rows int, order Order, fn func([]Event, []Session) error) error {
	sortAll := func(evs []Event, ss []Session) {
		sort.SliceStable(evs, func(i, j int) bool { return evs[i].Timestamp.Before(evs[j].Timestamp) })
		sort.SliceStable(ss, func(i, j int) bool { return ss[i].Start.Before(ss[j].Start) })
	}
	carry := make([][]Event, len(Sites)) // events of sessions that crossed midnight
	oneDay := func(siteIdx, day int) ([]Event, []Session) {
		evs, ss := genDay(rows, siteIdx, day)
		evs = append(evs, carry[siteIdx]...)
		carry[siteIdx] = nil
		sortAll(evs, ss)
		end := Start.AddDate(0, 0, day+1)
		cut := sort.Search(len(evs), func(i int) bool { return !evs[i].Timestamp.Before(end) })
		if day < Days-1 {
			carry[siteIdx] = append(carry[siteIdx], evs[cut:]...)
			evs = evs[:cut]
		}
		return evs, ss
	}
	if order == SiteSorted {
		for s := range Sites {
			for d := 0; d < Days; d++ {
				evs, ss := oneDay(s, d)
				if err := fn(evs, ss); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for d := 0; d < Days; d++ {
		var evs []Event
		var ss []Session
		for s := range Sites {
			e, x := oneDay(s, d)
			evs, ss = append(evs, e...), append(ss, x...)
		}
		sortAll(evs, ss)
		if err := fn(evs, ss); err != nil {
			return err
		}
	}
	return nil
}

// Micro builds one live-traffic batch shaped like a busy humble flush: new events
// and sessions in the newest partition of the benchmark site, plus updates to
// sessions created by the same run. Timestamps stay on the last day of the range.
func Micro(batch, nEvents, nNew, nUpd int) ([]Event, []Session, []Update) {
	r := rand.New(rand.NewPCG(Seed+1, uint64(batch)))
	base := Start.AddDate(0, 0, Days-1).Add(23*time.Hour + time.Duration(batch)*time.Second)
	site := Sites[0]
	sessID := func(b, i int) UUID { return uuidFrom(uint64(b)<<32|uint64(i)|1<<63, uint64(i)<<7|uint64(b)) }
	evs := make([]Event, nEvents)
	ss := make([]Session, nNew)
	for i := range ss {
		ss[i] = Session{SessionID: sessID(batch, i), Hostname: site.Host, SiteID: site.ID, Start: base, Pageviews: 1, IsBounce: true,
			EntryPage: paths.pick(r), ExitPage: paths.pick(r), UserID: uuidFrom(uint64(i)|1<<62, uint64(batch)),
			Country: countries.pick(r), City: cities.pick(r), ScreenType: screens.pick(r), OS: oses.pick(r), OSVersion: osVers.pick(r),
			Browser: browsers.pick(r), BrowserVersion: brVers.pick(r)}
	}
	for i := range evs {
		s := ss[i%nNew]
		evs[i] = Event{EventType: "pageview", UserID: s.UserID, SiteID: site.ID, SessionID: s.SessionID,
			Timestamp: base.Add(time.Duration(r.Int64N(1e6)) * time.Microsecond), Pathname: paths.pick(r), Hostname: site.Host,
			Country: s.Country, City: s.City, OS: s.OS, OSVersion: s.OSVersion, Browser: s.Browser, BrowserVersion: s.BrowserVersion, ScreenType: s.ScreenType}
	}
	sort.Slice(evs, func(i, j int) bool { return evs[i].Timestamp.Before(evs[j].Timestamp) })
	ups := make([]Update, nUpd)
	for i := range ups {
		ups[i] = Update{SessionID: sessID(max(batch-r.IntN(3), 0), r.IntN(nNew)), ExitPage: paths.pick(r), Timestamp: base.Add(time.Second)}
	}
	return evs, ss, ups
}
