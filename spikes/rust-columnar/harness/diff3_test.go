package harness

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/oracle"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
	"github.com/klauspost/compress/zstd"
)

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		n, _ := strconv.Atoi(v)
		return n
	}
	return def
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

// same compares results as JSON, with nil and empty slices equal.
func same(a, b any) bool {
	x, y := strings.ReplaceAll(js(a), "null", "[]"), strings.ReplaceAll(js(b), "null", "[]")
	return x == y
}

var codecNames = []string{"fixed", "packed", "packedzstd"}

type counts struct {
	queries, rollGo, rollRust, funnels, retention, diffs  int
	partsCompared, partsSHAEqual, segsRaw, segsZst, steps int
	manifestsEqual                                        int
}

// compareDirs checks the on-disk state of the Go and the Rust store after the same operations:
// MANIFEST byte for byte, every part by canonical digest (and counts exact SHA matches), every log
// segment byte for byte when raw and by decoded content when zstd-compressed.
func compareDirs(t *testing.T, gdir, rdir string, c *counts) error {
	gm, err1 := os.ReadFile(filepath.Join(gdir, "MANIFEST"))
	rm, err2 := os.ReadFile(filepath.Join(rdir, "MANIFEST"))
	if (err1 == nil) != (err2 == nil) {
		return fmt.Errorf("MANIFEST present in one dir only: go %v rust %v", err1, err2)
	}
	if err1 == nil {
		if string(gm) != string(rm) {
			return fmt.Errorf("MANIFEST differs\n go %s\nrust %s", gm, rm)
		}
		c.manifestsEqual++
		gs, gc, err := DirDigests(gdir)
		if err != nil {
			return err
		}
		rs, rc, err := DirDigests(rdir)
		if err != nil {
			return err
		}
		if len(gc) != len(rc) {
			return fmt.Errorf("part sets differ: go %d rust %d", len(gc), len(rc))
		}
		for k, v := range gc {
			if rc[k] != v {
				return fmt.Errorf("part %s: canonical digest differs (go %s rust %s)", k, v, rc[k])
			}
			c.partsCompared++
			if gs[k] == rs[k] {
				c.partsSHAEqual++
			}
		}
	}
	gl, _ := os.ReadDir(filepath.Join(gdir, "log"))
	rl, _ := os.ReadDir(filepath.Join(rdir, "log"))
	var gn, rn []string
	for _, e := range gl {
		gn = append(gn, e.Name())
	}
	for _, e := range rl {
		rn = append(rn, e.Name())
	}
	if js(gn) != js(rn) {
		return fmt.Errorf("log files differ\n go %v\nrust %v", gn, rn)
	}
	dec, _ := zstd.NewReader(nil)
	defer dec.Close()
	for _, n := range gn {
		a, err := os.ReadFile(filepath.Join(gdir, "log", n))
		if err != nil {
			return err
		}
		b, err := os.ReadFile(filepath.Join(rdir, "log", n))
		if err != nil {
			return err
		}
		if strings.HasSuffix(n, ".zst") {
			if a, err = dec.DecodeAll(a, nil); err != nil {
				return fmt.Errorf("%s (go): %v", n, err)
			}
			if b, err = dec.DecodeAll(b, nil); err != nil {
				return fmt.Errorf("%s (rust): %v", n, err)
			}
			c.segsZst++
		} else {
			c.segsRaw++
		}
		if string(a) != string(b) {
			return fmt.Errorf("log file %s differs (zst=%v)", n, strings.HasSuffix(n, ".zst"))
		}
	}
	return nil
}

func rustQuery(t *testing.T, r *Rust, q store.Query, rollups bool) ([]store.Row, int) {
	var resp struct {
		Rows []store.Row `json:"rows"`
		Hits int         `json:"rollup_hits"`
	}
	if err := r.Call(map[string]any{"op": "query", "q": q, "use_rollups": rollups}, &resp); err != nil {
		t.Fatalf("rust query: %v\n%s", err, js(q))
	}
	return resp.Rows, resp.Hits
}

// TestDifferential3: the Go store, the Rust store and DuckDB on the same random datasets, states
// and queries (the generator and seeds of go-columnar-v3's TestDifferential). Every query runs on
// both stores through the scan path and through rollups where they apply; all must equal DuckDB.
// After every step the two directories must hold the same MANIFEST, the same parts (canonical
// digest) and the same log.
func TestDifferential3(t *testing.T) {
	seeds := envInt("DIFF_SEEDS", 20)
	start := envInt("DIFF_START", 1)
	perStep := envInt("DIFF_QUERIES", 40)
	var c counts
	rs, err := StartRust()
	if err != nil {
		t.Fatal(err)
	}
	defer rs.Close()
	fail := func(format string, args ...any) {
		c.diffs++
		if c.diffs < 8 {
			t.Errorf(format, args...)
		}
		if c.diffs >= 8 {
			t.Fatalf("stopping after %d differences", c.diffs)
		}
	}
	for seed := start; seed < start+seeds; seed++ {
		d := newDataset(rand.New(rand.NewPCG(uint64(seed), 99)))
		root := t.TempDir()
		gdir, rdir := filepath.Join(root, "go"), filepath.Join(root, "rust")
		store.BlockRows = []int{1, 3, 16, 64, 1 << 16}[seed%5]
		store.DefaultCodec = []store.Codec{store.CodecFixedZstd, store.CodecPacked, store.CodecPackedZstd}[seed%3]
		store.RebuildBufferBytes = []int{512, 1 << 16, 32 << 20}[seed%3]
		ropen := map[string]any{"op": "open", "dir": rdir, "segment_bytes": 32 << 10, "block_rows": store.BlockRows,
			"codec": codecNames[seed%3], "rebuild_buf": store.RebuildBufferBytes}
		s, err := store.Open(gdir, store.Options{SegmentBytes: 32 << 10})
		if err != nil {
			t.Fatal(err)
		}
		if err := rs.Call(ropen, nil); err != nil {
			t.Fatal(err)
		}
		db, err := oracle.Open("")
		if err != nil {
			t.Fatal(err)
		}
		rcall := func(req map[string]any) {
			if err := rs.Call(req, nil); err != nil {
				t.Fatalf("seed %d rust %v: %v", seed, req["op"], err)
			}
		}
		for step := 0; step < 6; step++ {
			c.steps++
			evs := make([]store.Event, 1+d.r.IntN(400))
			for i := range evs {
				evs[i] = d.event()
			}
			for i := 0; i < min(5, len(evs)); i++ {
				u := d.users[d.r.IntN(len(d.users))]
				if p, ok := d.last[u]; ok {
					evs[i].User, evs[i].Stable, evs[i].Site, evs[i].TS = u, p.Stable, p.Site, p.TS
				}
			}
			if err := s.Append(evs); err != nil {
				t.Fatal(err)
			}
			rcall(map[string]any{"op": "append", "events": evs})
			if err := db.Append(evs); err != nil {
				t.Fatal(err)
			}
			switch d.r.IntN(8) {
			case 0, 1, 2:
				if err := s.Compact(); err != nil {
					t.Fatal(err)
				}
				rcall(map[string]any{"op": "compact"})
			case 3:
				s.Close()
				if s, err = store.Open(gdir, store.Options{SegmentBytes: 32 << 10}); err != nil {
					t.Fatal(err)
				}
				rcall(ropen)
			case 4:
				if err := s.Rebuild(); err != nil {
					t.Fatal(err)
				}
				rcall(map[string]any{"op": "rebuild"})
			case 5:
				site := d.sites[d.r.IntN(len(d.sites))]
				if err := s.DeleteSite(site); err != nil {
					t.Fatal(err)
				}
				rcall(map[string]any{"op": "delete_site", "site": site})
				if err := db.Tombstone(site, 1<<62); err != nil {
					t.Fatal(err)
				}
			case 6:
				cut := store.DayOf(d.anchor) - int64(d.r.IntN(10))
				if err := s.DropBefore("", cut); err != nil {
					t.Fatal(err)
				}
				rcall(map[string]any{"op": "drop_before", "site": "", "day": cut})
				if err := db.Tombstone("", cut*day); err != nil {
					t.Fatal(err)
				}
			}
			if err := compareDirs(t, gdir, rdir, &c); err != nil {
				fail("seed %d step %d: on-disk state: %v", seed, step, err)
			}
			if err := db.Materialize(); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < perStep; i++ {
				q := d.query()
				store.UseRollups = false
				gscan, err := s.Query(q)
				store.UseRollups = true
				if err != nil {
					t.Fatalf("seed %d go (scan): %v\n%s", seed, err, js(q))
				}
				h0 := store.RollupHits.Load()
				gro, err := s.Query(q)
				if err != nil {
					t.Fatalf("seed %d go: %v\n%s", seed, err, js(q))
				}
				if store.RollupHits.Load() > h0 {
					c.rollGo++
				}
				rscan, _ := rustQuery(t, rs, q, false)
				rro, hits := rustQuery(t, rs, q, true)
				if hits > 0 {
					c.rollRust++
				}
				want, err := db.Query(q)
				if err != nil {
					t.Fatalf("seed %d oracle: %v\n%s", seed, err, js(q))
				}
				c.queries++
				for _, x := range [][]store.Row{gscan, gro, rscan, rro, want} {
					normalize(x)
				}
				for _, p := range []struct {
					name string
					rows []store.Row
				}{{"go scan", gscan}, {"go rollup", gro}, {"rust scan", rscan}, {"rust rollup", rro}} {
					if !same(p.rows, want) {
						fail("seed %d step %d: %s: query %s\n got %s\nwant %s", seed, step, p.name, js(q), js(p.rows), js(want))
					}
				}
				if i%4 == 0 {
					fq := d.funnel()
					g, err := s.Funnel(fq)
					if err != nil {
						t.Fatalf("go funnel: %v", err)
					}
					var rf struct {
						Counts []int64 `json:"counts"`
					}
					if err := rs.Call(map[string]any{"op": "funnel", "fq": fq}, &rf); err != nil {
						t.Fatalf("rust funnel: %v\n%s", err, js(fq))
					}
					w, err := db.Funnel(fq)
					if err != nil {
						t.Fatalf("oracle funnel: %v", err)
					}
					c.funnels++
					if !same(g, w) || !same(rf.Counts, w) {
						fail("seed %d step %d: funnel %s\n go %v\nrust %v\nwant %v", seed, step, js(fq), g, rf.Counts, w)
					}
				}
				if i%8 == 0 {
					rq := d.retention()
					g, err := s.Retention(rq)
					if err != nil {
						t.Fatalf("go retention: %v", err)
					}
					var rr struct {
						Cells []store.RetentionCell `json:"cells"`
					}
					if err := rs.Call(map[string]any{"op": "retention", "rq": rq}, &rr); err != nil {
						t.Fatalf("rust retention: %v\n%s", err, js(rq))
					}
					w, err := db.Retention(rq)
					if err != nil {
						t.Fatalf("oracle retention: %v", err)
					}
					c.retention++
					if !same(g, w) || !same(rr.Cells, w) {
						fail("seed %d step %d: retention %s\n go %v\nrust %v\nwant %v", seed, step, js(rq), g, rr.Cells, w)
					}
				}
			}
		}
		// Cross-language open: each store opens the other's directory (a copy) as it is, without
		// rebuilding anything, and answers like the oracle.
		s.Close()
		rcall(map[string]any{"op": "close"})
		crossOpen(t, d, db, gdir, rdir, rs, seed, &c, fail)
		db.Close()
	}
	t.Logf("compared %d queries x4 paths (rollups: go %d, rust %d), %d funnels, %d retention over %d steps; %d differences",
		c.queries, c.rollGo, c.rollRust, c.funnels, c.retention, c.steps, c.diffs)
	t.Logf("on disk: %d manifests byte-equal, %d parts canonical-equal (%d also SHA-equal), %d raw segments byte-equal, %d zstd segments equal decoded",
		c.manifestsEqual, c.partsCompared, c.partsSHAEqual, c.segsRaw, c.segsZst)
	if c.rollRust*20 < c.queries && c.queries > 200 {
		t.Errorf("only %d of %d queries reached a Rust rollup", c.rollRust, c.queries)
	}
}

func copyTree(t *testing.T, from, to string) {
	t.Helper()
	err := filepath.Walk(from, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		dst := filepath.Join(to, rel)
		if info.IsDir() {
			return os.MkdirAll(dst, 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func crossOpen(t *testing.T, d *dataset, db *oracle.DB, gdir, rdir string, rs *Rust, seed int, c *counts, fail func(string, ...any)) {
	root := t.TempDir()
	goOnRust, rustOnGo := filepath.Join(root, "go-on-rust"), filepath.Join(root, "rust-on-go")
	copyTree(t, rdir, goOnRust)
	copyTree(t, gdir, rustOnGo)
	g, err := store.Open(goOnRust, store.Options{SegmentBytes: 32 << 10})
	if err != nil {
		t.Fatalf("seed %d: Go cannot open the Rust directory: %v", seed, err)
	}
	defer g.Close()
	if g.Stats().RebuiltOnOpen {
		fail("seed %d: Go rebuilt the Rust directory on open", seed)
	}
	if err := rs.Call(map[string]any{"op": "open", "dir": rustOnGo, "segment_bytes": 32 << 10}, nil); err != nil {
		t.Fatalf("seed %d: Rust cannot open the Go directory: %v", seed, err)
	}
	defer rs.Call(map[string]any{"op": "close"}, nil)
	var st struct {
		Stats struct{ RebuiltOnOpen bool } `json:"stats"`
	}
	if err := rs.Call(map[string]any{"op": "stats"}, &st); err != nil {
		t.Fatal(err)
	}
	if st.Stats.RebuiltOnOpen {
		fail("seed %d: Rust rebuilt the Go directory on open", seed)
	}
	for i := 0; i < 20; i++ {
		q := d.query()
		got, err := g.Query(q)
		if err != nil {
			t.Fatalf("seed %d go-on-rust: %v", seed, err)
		}
		rro, _ := rustQuery(t, rs, q, true)
		want, err := db.Query(q)
		if err != nil {
			t.Fatal(err)
		}
		normalize(got)
		normalize(rro)
		normalize(want)
		c.queries++
		if !same(got, want) {
			fail("seed %d: Go on the Rust dir: query %s\n got %s\nwant %s", seed, js(q), js(got), js(want))
		}
		if !same(rro, want) {
			fail("seed %d: Rust on the Go dir: query %s\n got %s\nwant %s", seed, js(q), js(rro), js(want))
		}
	}
	// Scans of both directories return the same events.
	var ge []store.Event
	if err := g.Scan("", func(e store.Event) error { ge = append(ge, e); return nil }); err != nil {
		t.Fatal(err)
	}
	var re struct {
		Events []store.Event `json:"events"`
	}
	if err := rs.Call(map[string]any{"op": "scan", "site": ""}, &re); err != nil {
		t.Fatal(err)
	}
	key := func(e store.Event) string { return js(e) }
	sort.Slice(ge, func(i, j int) bool { return key(ge[i]) < key(ge[j]) })
	sort.Slice(re.Events, func(i, j int) bool { return key(re.Events[i]) < key(re.Events[j]) })
	if !same(ge, re.Events) {
		fail("seed %d: scans of the swapped directories differ (%d vs %d events)", seed, len(ge), len(re.Events))
	}
}
