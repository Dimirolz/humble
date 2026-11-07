// hharness dumps Go's benchmark query set (benchq.Specs and RandomSpecs(300, 2025)) to JSON for
// `rstore bench-queries -specs F`, so that both engines run exactly the same queries. Specs are
// closures; a recording Engine captures what each one asks for.
//
//	hharness specs -out specs.json
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"runtime/metrics"
	"sort"

	"github.com/Dimirolz/humble/spikes/rust-columnar/harness"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/benchq"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/gen"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

type spec struct {
	Name string                `json:"name"`
	Kind string                `json:"kind"`
	Q    *store.Query          `json:"q,omitempty"`
	Q2   *store.Query          `json:"q2,omitempty"`
	FQ   *store.FunnelQuery    `json:"fq,omitempty"`
	RQ   *store.RetentionQuery `json:"rq,omitempty"`
	Site string                `json:"site,omitempty"`
	Now  int64                 `json:"now,omitempty"`
}

type rec struct{ s *spec }

func (r rec) Query(q store.Query) ([]store.Row, error) {
	if r.s.Q == nil {
		r.s.Kind, r.s.Q = "query", &q
	} else {
		r.s.Kind, r.s.Q2 = "compare", &q
	}
	return nil, nil
}
func (r rec) Funnel(q store.FunnelQuery) ([]int64, error) { r.s.Kind, r.s.FQ = "funnel", &q; return nil, nil }
func (r rec) Retention(q store.RetentionQuery) ([]store.RetentionCell, error) {
	r.s.Kind, r.s.RQ = "retention", &q
	return nil, nil
}
func (r rec) Realtime(site string, now int64) (int64, error) {
	r.s.Kind, r.s.Site, r.s.Now = "realtime", site, now
	return 0, nil
}

func dump(ss []benchq.Spec) []spec {
	var out []spec
	for _, s := range ss {
		x := spec{Name: s.Name}
		if _, err := s.Run(rec{&x}); err != nil {
			panic(err)
		}
		out = append(out, x)
	}
	return out
}

func die(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

type engine struct{ *store.Store }

// benchAllocs: allocations of the dashboard (the 49 specs) in a fresh process, cold pass then one
// warm pass, from runtime/metrics; heap = live heap objects after a forced GC is NOT taken (the
// number is what the process holds, like Rust's live bytes, minus garbage not yet collected).
func benchAllocs(dir string) {
	s, err := store.Open(dir, store.Options{})
	die(err)
	names := []string{"/gc/heap/allocs:objects", "/gc/heap/allocs:bytes", "/memory/classes/heap/objects:bytes", "/gc/heap/live:bytes"}
	snap := func() []uint64 {
		ss := make([]metrics.Sample, len(names))
		for i, n := range names {
			ss[i].Name = n
		}
		metrics.Read(ss)
		out := make([]uint64, len(ss))
		for i := range ss {
			out[i] = ss[i].Value.Uint64()
		}
		return out
	}
	specs := benchq.Specs()
	run := func() {
		for _, sp := range specs {
			_, err := sp.Run(engine{s})
			die(err)
		}
	}
	m0 := snap()
	run()
	m1 := snap()
	run()
	m2 := snap()
	mib := func(x uint64) float64 { return float64(x) / (1 << 20) }
	b, _ := json.Marshal(map[string]any{"cold_allocs": m1[0] - m0[0], "cold_alloc_mib": mib(m1[1] - m0[1]),
		"warm_allocs": m2[0] - m1[0], "warm_alloc_mib": mib(m2[1] - m1[1]),
		"heap_after_cold_mib": mib(m1[2]), "heap_after_warm_mib": mib(m2[2]), "live_after_last_gc_mib": mib(m2[3]),
		"rss_mib": benchq.RSSMiB("VmRSS")})
	fmt.Println(string(b))
	s.Close()
}

// cmpdirs: two store directories hold the same MANIFEST and the same parts (canonical digests).
func cmpdirs(a, b string) {
	ma, err := os.ReadFile(a + "/MANIFEST")
	die(err)
	mb, err := os.ReadFile(b + "/MANIFEST")
	die(err)
	_, ca, err := harness.DirDigests(a)
	die(err)
	sa, cb, err := harness.DirDigests(b)
	die(err)
	_ = sa
	var bad []string
	for k, v := range ca {
		if cb[k] != v {
			bad = append(bad, k)
		}
	}
	for k := range cb {
		if _, ok := ca[k]; !ok {
			bad = append(bad, k)
		}
	}
	sort.Strings(bad)
	b2, _ := json.Marshal(map[string]any{"manifest_equal": string(ma) == string(mb), "parts": len(ca), "parts_differing": bad})
	fmt.Println(string(b2))
	if len(bad) > 0 || string(ma) != string(mb) {
		os.Exit(1)
	}
}

func main() {
	if len(os.Args) >= 3 && os.Args[1] == "bench-allocs" {
		benchAllocs(os.Args[2])
		return
	}
	if len(os.Args) >= 4 && os.Args[1] == "cmpdirs" {
		cmpdirs(os.Args[2], os.Args[3])
		return
	}
	if len(os.Args) < 2 || os.Args[1] != "specs" {
		os.Stderr.WriteString("usage: hharness specs -out F | bench-allocs DIR | cmpdirs A B\n")
		os.Exit(2)
	}
	fl := flag.NewFlagSet("specs", flag.ExitOnError)
	out := fl.String("out", "specs.json", "")
	fl.Parse(os.Args[2:])
	b, err := json.Marshal(map[string]any{
		"open_query": store.Query{Site: benchq.Site, From: gen.Start.UnixMicro(), To: gen.Start.AddDate(0, 0, gen.Days).UnixMicro()},
		"specs":      dump(benchq.Specs()),
		"randoms":    dump(benchq.RandomSpecs(benchq.RandomN(), 2025)),
	})
	if err != nil {
		panic(err)
	}
	if err := os.WriteFile(*out, b, 0o644); err != nil {
		panic(err)
	}
}
