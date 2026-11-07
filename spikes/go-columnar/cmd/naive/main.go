// naive runs the benchmark phases against the pure-Go store. Build with CGO_ENABLED=0.
package main

import (
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar/bench"
	"github.com/Dimirolz/humble/spikes/go-columnar/gen"
	"github.com/Dimirolz/humble/spikes/go-columnar/store"
)

type engine struct{ s *store.Store }

func (e engine) Append(evs []gen.Event, ss []gen.Session) error {
	if err := e.s.AppendEvents(evs); err != nil {
		return err
	}
	if err := e.s.AppendSessions(ss); err != nil {
		return err
	}
	return e.s.Flush()
}
func (e engine) Finish() error { return nil } // Flush is already fsynced
func (e engine) Close() error  { return e.s.Close() }

// Micro ignores updates: the store has no update path. A real integration would
// keep open sessions in memory (lost on crash without a WAL) and append them closed.
func (e engine) Micro(evs []gen.Event, ss []gen.Session, _ []gen.Update) error {
	return e.Append(evs, ss)
}

func rows(in []store.Row) bench.Result {
	out := make(bench.Result, len(in))
	for i, r := range in {
		out[i] = bench.Row{Key: r.Key, Vals: []float64{float64(r.Count), r.Percent}}
	}
	return out
}

func key(us int64, layout string) string {
	return time.UnixMicro(us).UTC().Format(layout)
}

func series(in []store.Point, layout string) bench.Result {
	out := make(bench.Result, len(in))
	for i, p := range in {
		out[i] = bench.Row{Key: key(p.Bucket, layout), Vals: []float64{p.Value}}
	}
	return out
}

func one(v float64) bench.Result { return bench.Result{{Vals: []float64{v}}} }

const (
	dayUs  = int64(86400) * 1e6
	hourUs = int64(3600) * 1e6
)

func (e engine) Queries() []bench.Query {
	s := e.s
	q := func(name string, f func(site string, from, to int64) bench.Result) bench.Query {
		return bench.Query{Name: name, Run: func(r bench.Range) (bench.Result, error) {
			return f(r.Site, r.From.UnixMicro(), r.To.UnixMicro()), nil
		}}
	}
	ratio := func(f func(store.SessionStats) float64) func(string, int64, int64) bench.Result {
		return func(site string, from, to int64) bench.Result { return one(f(s.SessionTotals(site, from, to))) }
	}
	visitors := func(site string, from, to int64) bench.Result { return one(float64(s.Visitors(site, from, to))) }
	return []bench.Query{
		q("total_pageviews", func(site string, from, to int64) bench.Result { return one(float64(s.Pageviews(site, from, to))) }),
		q("unique_visitors", visitors),
		q("unique_visitors_exact", visitors),
		q("sessions", ratio(func(st store.SessionStats) float64 { return float64(st.Sessions) })),
		q("bounce_rate", ratio(func(st store.SessionStats) float64 { return float64(st.Bounces) / float64(st.Sessions) })),
		q("avg_duration", ratio(func(st store.SessionStats) float64 { return float64(st.Duration) / float64(st.Sessions) })),
		q("views_per_visit", ratio(func(st store.SessionStats) float64 { return float64(st.Pageviews) / float64(st.Sessions) })),
		q("top_pages", func(site string, from, to int64) bench.Result {
			return rows(s.TopEvents(site, "pathname", from, to, 10))
		}),
		q("top_referrers", func(site string, from, to int64) bench.Result {
			return rows(s.TopEvents(site, "referrer_hostname", from, to, 10))
		}),
		q("top_countries", func(site string, from, to int64) bench.Result {
			return rows(s.TopSessions(site, "country", from, to, 10))
		}),
		q("browsers", func(site string, from, to int64) bench.Result {
			return rows(s.TopSessions(site, "browser", from, to, 5))
		}),
		q("devices", func(site string, from, to int64) bench.Result {
			return rows(s.TopSessions(site, "screen_type", from, to, 5))
		}),
		q("pageviews_per_day", func(site string, from, to int64) bench.Result {
			return series(s.PageviewsSeries(site, from, to, dayUs), "2006-01-02T15")
		}),
		q("pageviews_per_hour", func(site string, from, to int64) bench.Result {
			return series(s.PageviewsSeries(site, from, to, hourUs), "2006-01-02T15")
		}),
		q("visitors_per_day", func(site string, from, to int64) bench.Result {
			return series(s.VisitorsPerDay(site, from, to), "2006-01-02T15")
		}),
		q("bounce_per_day", func(site string, from, to int64) bench.Result {
			var out bench.Result
			for _, d := range s.SessionsPerDay(site, from, to) {
				out = append(out, bench.Row{Key: key(d.Day, "2006-01-02T15"), Vals: []float64{float64(d.Bounces) / float64(d.Sessions)}})
			}
			return out
		}),
		q("filtered_country_path", func(site string, from, to int64) bench.Result {
			v, u := s.Filtered(site, from, to, store.Pred{Column: "country", Value: gen.FilterCountry()}, store.Pred{Column: "pathname", Value: gen.FilterPath()})
			return bench.Result{{Vals: []float64{float64(v), float64(u)}}}
		}),
		q("utm_campaigns_join", func(site string, from, to int64) bench.Result {
			var out bench.Result
			for _, r := range s.UTMCampaigns(site, from, to, 6) {
				out = append(out, bench.Row{Key: r.Title, Vals: []float64{float64(r.Visitors), float64(r.Views), r.AvgDuration, r.EngagementRate, r.ViewsPct, r.VisitorsPct}})
			}
			return out
		}),
	}
}

func main() {
	bench.Main(func(dir string, _ bool, _ bench.Options) (bench.Engine, error) {
		s, err := store.Open(dir)
		return engine{s}, err
	}, "naive")
}
