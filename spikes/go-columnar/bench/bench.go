// Package bench is the engine-agnostic harness: both binaries run the same phases
// and emit the same JSON, one process per phase so RSS and cold-open numbers are real.
package bench

import (
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar/gen"
)

// Row is a canonical result row, comparable between engines.
type Row struct {
	Key  string
	Vals []float64
}
type Result []Row

// Range is a query's parameters.
type Range struct {
	Site     string
	From, To time.Time
}

type Query struct {
	Name string
	Run  func(Range) (Result, error)
}

type Engine interface {
	Append(evs []gen.Event, ss []gen.Session) error
	// Finish makes everything durable; it counts towards ingest time.
	Finish() error
	Queries() []Query
	Micro(evs []gen.Event, ss []gen.Session, ups []gen.Update) error
	Close() error
}

type Options struct {
	Index   bool
	Threads int
}

type Factory func(dir string, create bool, o Options) (Engine, error)

type Mem struct {
	RSSMiB, HWMMiB, GoHeapMiB float64
}

func ReadMem() Mem {
	debug.FreeOSMemory()
	var m Mem
	b, _ := os.ReadFile("/proc/self/status")
	get := func(k string) float64 {
		g := regexp.MustCompile(k + `:\s+(\d+) kB`).FindSubmatch(b)
		if g == nil {
			return 0
		}
		v, _ := strconv.ParseFloat(string(g[1]), 64)
		return v / 1024
	}
	m.RSSMiB, m.HWMMiB = get("VmRSS"), get("VmHWM")
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	m.GoHeapMiB = float64(ms.HeapAlloc) / (1 << 20)
	return m
}

func DirSize(dir string) int64 {
	var n int64
	filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if i, e := d.Info(); e == nil {
				n += i.Size()
			}
		}
		return nil
	})
	return n
}

type QStat struct {
	Name         string
	Range        string
	P50Us, P95Us float64
	Runs         int
}

// Report is one phase's output.
type Report struct {
	Phase     string
	Label     string
	Rows      int     `json:",omitempty"`
	Sessions  int     `json:",omitempty"`
	IngestSec float64 `json:",omitempty"`
	GenSec    float64 `json:",omitempty"`
	DiskMiB   float64 `json:",omitempty"`
	OpenMs    float64 `json:",omitempty"`
	FirstMs   float64 `json:",omitempty"` // first query after open
	ColdAllMs float64 `json:",omitempty"` // every query once, starting cold
	Mem       Mem
	MemOpen   *Mem              `json:",omitempty"`
	Queries   []QStat           `json:",omitempty"`
	MicroP50  float64           `json:",omitempty"`
	MicroP95  float64           `json:",omitempty"`
	AppendP50 float64           `json:",omitempty"` // same batches without session updates
	AppendP95 float64           `json:",omitempty"`
	Results   map[string]Result `json:",omitempty"`
}

func ranges() []struct {
	Name string
	R    Range
} {
	end := gen.Start.AddDate(0, 0, gen.Days).Add(-time.Microsecond)
	return []struct {
		Name string
		R    Range
	}{
		{"7d", Range{gen.BenchSite, gen.Start.AddDate(0, 0, gen.Days-7), end}},
		{"30d", Range{gen.BenchSite, gen.Start, end}},
	}
}

func percentile(sorted []float64, p float64) float64 {
	return sorted[min(int(float64(len(sorted))*p), len(sorted)-1)]
}

// Main runs a phase: gen | ingest | query | micro.
func Main(factory Factory, codeName string) {
	var (
		dir     = flag.String("dir", "", "data directory")
		rows    = flag.Int("rows", 1_000_000, "approximate pageviews")
		order   = flag.String("order", "arrival", "ingest order: arrival|sorted")
		index   = flag.Bool("index", false, "DuckDB: create humble's ART index")
		threads = flag.Int("threads", 0, "DuckDB: threads (0 = default, all cores)")
		runs    = flag.Int("runs", 50, "warm runs per query")
		label   = flag.String("label", codeName, "label for the report")
		out     = flag.String("o", "", "report JSON path")
	)
	flag.Parse()
	phase := flag.Arg(0)
	r := Report{Phase: phase, Label: *label}
	opt := Options{Index: *index, Threads: *threads}
	fatal := func(err error) {
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s %s: %v\n", *label, phase, err)
			os.Exit(1)
		}
	}
	switch phase {
	case "gen": // generator baseline: its own time and memory are not an engine's
		t0 := time.Now()
		fatal(gen.Walk(*rows, gen.Arrival, func(e []gen.Event, s []gen.Session) error {
			r.Rows += len(e)
			r.Sessions += len(s)
			return nil
		}))
		r.GenSec = time.Since(t0).Seconds()
	case "ingest":
		fatal(os.RemoveAll(*dir))
		fatal(os.MkdirAll(*dir, 0o755))
		e, err := factory(*dir, true, opt)
		fatal(err)
		var spent time.Duration
		fatal(gen.Walk(*rows, gen.Order(*order), func(evs []gen.Event, ss []gen.Session) error {
			t := time.Now()
			err := e.Append(evs, ss)
			spent += time.Since(t)
			r.Rows += len(evs)
			r.Sessions += len(ss)
			return err
		}))
		t := time.Now()
		fatal(e.Finish())
		spent += time.Since(t)
		r.IngestSec = spent.Seconds()
		r.Mem = ReadMem()
		fatal(e.Close())
		r.DiskMiB = float64(DirSize(*dir)) / (1 << 20)
	case "query":
		t := time.Now()
		e, err := factory(*dir, false, opt)
		fatal(err)
		r.OpenMs = ms(time.Since(t))
		m := ReadMem()
		r.MemOpen = &m
		qs := e.Queries()
		rgs := ranges()
		t = time.Now()
		_, err = qs[0].Run(rgs[1].R)
		fatal(err)
		r.FirstMs = ms(time.Since(t))
		t = time.Now()
		for _, q := range qs {
			_, err := q.Run(rgs[1].R)
			fatal(err)
		}
		r.ColdAllMs = ms(time.Since(t))
		r.Results = map[string]Result{}
		for _, rg := range rgs {
			for _, q := range qs {
				res, err := q.Run(rg.R) // warm-up, kept for cross-engine verification
				fatal(err)
				r.Results[q.Name+"/"+rg.Name] = res
				ts := make([]float64, 0, *runs)
				for i := 0; i < *runs; i++ {
					t := time.Now()
					_, err := q.Run(rg.R)
					fatal(err)
					ts = append(ts, float64(time.Since(t).Microseconds()))
				}
				sort.Float64s(ts)
				r.Queries = append(r.Queries, QStat{q.Name, rg.Name, percentile(ts, .5), percentile(ts, .95), *runs})
			}
		}
		r.Mem = ReadMem()
		fatal(e.Close())
	case "micro": // 1s-tick flushes in the shape of humble's buffer: 1000 events, 400 new sessions, 600 updates
		e, err := factory(*dir, false, opt)
		fatal(err)
		batches := func(offset int, withUpdates bool) (p50, p95 float64) {
			ts := make([]float64, 0, *runs)
			for i := 0; i < *runs; i++ {
				evs, ss, ups := gen.Micro(offset+i, 1000, 400, 600)
				if !withUpdates {
					ups = nil
				}
				t := time.Now()
				fatal(e.Micro(evs, ss, ups))
				ts = append(ts, ms(time.Since(t)))
			}
			sort.Float64s(ts)
			return percentile(ts, .5), percentile(ts, .95)
		}
		r.AppendP50, r.AppendP95 = batches(1000, false)
		r.MicroP50, r.MicroP95 = batches(0, true)
		r.Mem = ReadMem()
		fatal(e.Close())
	default:
		fatal(fmt.Errorf("unknown phase %q", phase))
	}
	b, err := json.Marshal(r)
	fatal(err)
	if *out != "" {
		fatal(os.WriteFile(*out, b, 0o644))
	}
	r.Results = nil
	b, _ = json.Marshal(r)
	fmt.Println(string(b))
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
