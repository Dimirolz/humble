// hstore is the pure-Go store's command line: ingest generated data, compact, rebuild, query, verify,
// and the benchmark phases (each in its own process, so RSS and cold numbers are real).
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"reflect"
	"runtime"
	"runtime/pprof"
	"slices"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/benchq"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/gen"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

func die(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `usage: hstore <command> [flags] <dir>
  ingest   -rows N [-batch 1000] [-tail 1000000]   generate and ingest (ack = fsync)
  compact                                         compact the tail
  rebuild                                         rebuild all derived files from the log
  verify                                          check derived files against a fresh rebuild
  query    -json '<store.Query>'                  run a query
  gc                                              physically erase deleted events from the log
  bench-open | bench-queries -runs N -out F | bench-flush -n N -out F | bench-small | bench-lifecycle | bench-rebuild`)
	os.Exit(2)
}

// envConfig lets the benchmark scripts compare encodings with one binary.
func envConfig() {
	switch os.Getenv("HSTORE_CODEC") {
	case "fixed":
		store.DefaultCodec = store.CodecFixedZstd
	case "packed":
		store.DefaultCodec = store.CodecPacked
	case "packedzstd":
		store.DefaultCodec = store.CodecPackedZstd
	}
	if v, err := strconv.Atoi(os.Getenv("HSTORE_REBUILD_BUF_MB")); err == nil {
		store.RebuildBufferBytes = v << 20
	}
	if v, err := strconv.Atoi(os.Getenv("HSTORE_REBUILD_INFLIGHT_MB")); err == nil {
		store.RebuildInflightBytes = v << 20
	}
	if v := os.Getenv("HSTORE_BLOCK"); v != "" {
		fmt.Sscan(v, &store.BlockRows)
	}
}

func main() {
	envConfig()
	if len(os.Args) < 3 {
		usage()
	}
	cmd := os.Args[1]
	fl := flag.NewFlagSet(cmd, flag.ExitOnError)
	rows := fl.Int("rows", 1_000_000, "pageviews")
	batch := fl.Int("batch", 1000, "events per fsync")
	tail := fl.Int("tail", 250_000, "auto-compact threshold")
	runs := fl.Int("runs", 30, "warm repetitions")
	out := fl.String("out", "/dev/stdout", "metrics file")
	n := fl.Int("n", 30, "batches")
	qj := fl.String("json", "", "query")
	cpuProf := fl.String("cpuprofile", "", "write a CPU profile")
	memProf := fl.String("memprofile", "", "write heap profiles: <f>.peak (largest live heap seen) and <f>.end")
	stdin := fl.Bool("stdin", false, "ingest: read events framed by gen-stream from stdin, so that the peak excludes the generator")
	noRandom := fl.Bool("norandom", false, "bench-queries: dashboard only, no random queries")
	fl.Parse(os.Args[2:])
	if *cpuProf != "" {
		f, err := os.Create(*cpuProf)
		die(err)
		die(pprof.StartCPUProfile(f))
		defer pprof.StopCPUProfile()
		stopCPU = pprof.StopCPUProfile
	}
	if *memProf != "" {
		runtime.MemProfileRate = 64 << 10
		stop := peakHeapProfile(*memProf + ".peak")
		defer func() {
			stop()
			f, err := os.Create(*memProf + ".end")
			die(err)
			die(pprof.Lookup("heap").WriteTo(f, 0))
			f.Close()
			if g, err := os.Create(*memProf + ".allocs"); err == nil {
				pprof.Lookup("allocs").WriteTo(g, 0)
				g.Close()
			}
		}()
	}
	if cmd == "gen-stream" {
		w := bufio.NewWriterSize(os.Stdout, 1<<20)
		var buf []byte
		die(gen.Walk(*rows, func(evs []store.Event) error {
			for i := range evs {
				buf = store.EncodeEvent(buf[:0], &evs[i])
				var h [4]byte
				binary.LittleEndian.PutUint32(h[:], uint32(len(buf)))
				w.Write(h[:])
				if _, err := w.Write(buf); err != nil {
					return err
				}
			}
			return nil
		}))
		die(w.Flush())
		return
	}
	dir := fl.Arg(0)
	if dir == "" {
		usage()
	}
	switch cmd {
	case "ingest":
		s, err := store.Open(dir, store.Options{AutoCompactRows: *tail})
		die(err)
		t0 := time.Now()
		total := 0
		if *stdin {
			r := bufio.NewReaderSize(os.Stdin, 1<<20)
			b := make([]store.Event, 0, *batch)
			var p []byte
			for {
				var h [4]byte
				_, err := io.ReadFull(r, h[:])
				if err == nil {
					p = slices.Grow(p[:0], int(binary.LittleEndian.Uint32(h[:])))[:binary.LittleEndian.Uint32(h[:])]
					_, err = io.ReadFull(r, p)
					if err == nil {
						var ev store.Event
						ev, err = store.DecodeEvent(p)
						die(err)
						b = append(b, ev)
						total++
					}
				}
				if err == io.EOF {
					break
				}
				die(err)
				if len(b) == *batch {
					die(s.Append(b))
					b = make([]store.Event, 0, *batch)
				}
			}
			if len(b) > 0 {
				die(s.Append(b))
			}
		} else {
			die(gen.Walk(*rows, func(evs []store.Event) error {
				for len(evs) > 0 {
					k := min(*batch, len(evs))
					b := make([]store.Event, k)
					copy(b, evs[:k])
					if err := s.Append(b); err != nil {
						return err
					}
					total += k
					evs = evs[k:]
				}
				return nil
			}))
		}
		ack := time.Since(t0)
		t1 := time.Now()
		die(s.Compact())
		final := time.Since(t1)
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"events": total, "ack_s": ack.Seconds(), "final_compact_s": final.Seconds(),
			"total_s": time.Since(t0).Seconds(), "peak_rss_mib": benchq.RSSMiB("VmHWM"), "rss_mib": benchq.RSSMiB("VmRSS")}))
	case "compact":
		s, err := store.Open(dir, store.Options{})
		die(err)
		t0 := time.Now()
		die(s.Compact())
		fmt.Println("compacted in", time.Since(t0))
		die(s.Close())
	case "rebuild":
		s, err := store.Open(dir, store.Options{})
		die(err)
		t0 := time.Now()
		die(s.Rebuild())
		fmt.Println("rebuilt in", time.Since(t0), fmt.Sprintf("%+v", s.Stats()))
		die(s.Close())
	case "scrub":
		s, err := store.Open(dir, store.Options{})
		die(err)
		t0 := time.Now()
		die(s.ScrubLog())
		fmt.Println("log checksums ok in", time.Since(t0))
		die(s.Close())
	case "verify":
		s, err := store.Open(dir, store.Options{})
		die(err)
		die(s.Compact())
		got, w, err := s.PartDigests()
		die(err)
		die(s.Close())
		want, err := store.RebuildDigests(nil, dir, w)
		die(err)
		if !reflect.DeepEqual(got, want) {
			die(fmt.Errorf("derived files differ from a fresh rebuild"))
		}
		fmt.Printf("ok: %d parts equal a rebuild at watermark %d\n", len(got), w)
	case "gc":
		s, err := store.Open(dir, store.Options{})
		die(err)
		die(s.GCLog())
		die(s.Close())
	case "query":
		var q store.Query
		die(json.Unmarshal([]byte(*qj), &q))
		s, err := store.Open(dir, store.Options{})
		die(err)
		rows, err := s.Query(q)
		die(err)
		for _, r := range rows {
			fmt.Printf("%q pageviews=%d visitors=%d sessions=%d bounce=%.3f avg_s=%.1f views_per_session=%.2f events=%d\n",
				r.Key, r.Pageviews, r.Visitors, r.Sessions, r.BounceRate(), r.AvgDurationSeconds(), r.ViewsPerSession(), r.Events)
		}
		die(s.Close())
	case "bench-open":
		t0 := time.Now()
		s, err := store.Open(dir, store.Options{})
		die(err)
		openMS := ms(t0)
		rssOpen := benchq.RSSMiB("VmRSS")
		t1 := time.Now()
		_, err = s.Query(store.Query{Site: benchq.Site, From: gen.Start.UnixMicro(), To: gen.Start.AddDate(0, 0, gen.Days).UnixMicro()})
		die(err)
		first := ms(t1)
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"open_ms": openMS, "first_query_ms": first, "rss_open_mib": rssOpen, "rss_first_query_mib": benchq.RSSMiB("VmRSS")}))
	case "bench-queries":
		s, err := store.Open(dir, store.Options{})
		die(err)
		benchq.NoRandom = *noRandom
		res, err := benchq.RunAll(engine{s}, *runs)
		die(err)
		for k, v := range benchq.MemReport() {
			res[k] = v
		}
		die(benchq.Emit(*out, res))
		die(s.Close())
	case "bench-flush":
		s, err := store.Open(dir, store.Options{})
		die(err)
		lat := make([]float64, 0, *n)
		qlat := make([]float64, 0, *n)
		cl := make([]float64, 0, *n)
		last := gen.Start.AddDate(0, 0, gen.Days)
		q := store.Query{Site: benchq.Site, From: gen.Start.AddDate(0, 0, gen.Days-1).UnixMicro(), To: last.UnixMicro(), GroupBy: "path", Limit: 10}
		for i := 0; i < *n; i++ {
			b := benchq.MicroBatch(i, 1000)
			t0 := time.Now()
			die(s.Append(b))
			lat = append(lat, ms2(t0))
			t1 := time.Now()
			_, err := s.Query(q) // freshness: the first query after a flush re-merges the newest day
			die(err)
			qlat = append(qlat, ms2(t1))
			if i%5 == 4 { // a compaction of the newest day every 5 flushes
				t2 := time.Now()
				die(s.Compact())
				cl = append(cl, ms2(t2))
			}
		}
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"append_p50_ms": pct(lat, .5), "append_p95_ms": pct(lat, .95),
			"query_after_flush_p50_ms": pct(qlat, .5), "query_after_flush_p95_ms": pct(qlat, .95),
			"newest_day_compact_p50_ms": pct(cl, .5), "newest_day_compact_p95_ms": pct(cl, .95)}))
	case "bench-small":
		// many small batches: 2000 flushes of 50 events on the newest day, then one compaction.
		s, err := store.Open(dir, store.Options{})
		die(err)
		var wg sync.WaitGroup
		sem := make(chan struct{}, 16)
		t0 := time.Now()
		for i := 0; i < 2000; i++ {
			wg.Add(1)
			sem <- struct{}{}
			go func(i int) {
				defer wg.Done()
				defer func() { <-sem }()
				die(s.Append(benchq.MicroBatch(100000+i, 50)))
			}(i)
		}
		wg.Wait()
		ingest := time.Since(t0).Seconds()
		t1 := time.Now()
		die(s.Compact())
		c := time.Since(t1).Seconds()
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"small_batches": 2000, "events": 100000, "ingest_16_clients_s": ingest, "compact_s": c}))
	case "bench-lifecycle":
		s, err := store.Open(dir, store.Options{})
		die(err)
		t0 := time.Now()
		die(s.DropBefore("site-d", store.DayOf(gen.Start.UnixMicro())+7))
		drop := ms(t0)
		t1 := time.Now()
		die(s.DeleteSite("site-c"))
		del := ms(t1)
		t2 := time.Now()
		die(s.GCLog())
		gc := ms(t2)
		res := map[string]any{}
		for _, site := range []string{"site-c", "site-d"} {
			r, err := s.Query(store.Query{Site: site, From: gen.Start.UnixMicro(), To: gen.Start.AddDate(0, 0, gen.Days).UnixMicro(), GroupBy: "time:week", TZ: "UTC"})
			die(err)
			res["q:after/"+site] = r
		}
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"retention_ms": drop, "delete_site_ms": del, "log_gc_ms": gc, "results": res}))
	case "bench-rebuild":
		s, err := store.Open(dir, store.Options{})
		die(err)
		t0 := time.Now()
		die(s.Rebuild())
		sec := time.Since(t0).Seconds()
		die(s.Close())
		die(benchq.Emit(*out, map[string]any{"rebuild_s": sec, "peak_rss_mib": benchq.RSSMiB("VmHWM")}))
	default:
		usage()
	}
}

type engine struct{ *store.Store }

var stopCPU = func() {}

// peakHeapProfile samples the live heap and writes a heap profile whenever it grew by 10%.
func peakHeapProfile(path string) (stop func()) {
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		var peak uint64
		t := time.NewTicker(100 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				var m runtime.MemStats
				runtime.ReadMemStats(&m)
				if m.HeapAlloc > peak+peak/10 {
					peak = m.HeapAlloc
					if f, err := os.Create(path); err == nil {
						pprof.Lookup("heap").WriteTo(f, 0)
						f.Close()
					}
				}
			}
		}
	}()
	return func() { close(done); <-finished }
}

func ms(t time.Time) float64  { return float64(time.Since(t).Microseconds()) / 1000 }
func ms2(t time.Time) float64 { return ms(t) }

func pct(xs []float64, p float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	return s[min(int(float64(len(s))*p), len(s)-1)]
}
