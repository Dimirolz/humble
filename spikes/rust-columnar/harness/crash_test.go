package harness

// The kill -9 crash loop of go-columnar-v3/crashtest, driving the Rust crash worker (`rstore
// crashworker`). The ledger and the checks are Go's (copied: they live in a _test file there);
// verification runs in the Rust store through `rstore serve`, and every 10th iteration Go also opens
// a copy of the directory the Rust worker left and must see the same events without rebuilding.
// Event content is checked against crashtest.Event, so this also validates the Rust port of
// math/rand/v2's PCG and Uint64N, which the worker uses to generate events.

import (
	"bufio"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/crashtest"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

var points = []string{
	"wal-before-write", "wal-mid-write", "wal-before-fsync", "wal-after-fsync", "wal-rotate-after-seal",
	"seg-create-before-header", "seg-create-before-dirsync", "seg-compress-before-rename", "seg-compress-before-dirsync", "seg-compress-before-remove",
	"compact-start", "part-before-fsync", "part-before-rename", "part-after-rename", "compact-before-manifest",
	"manifest-before-rename", "manifest-before-dirsync", "compact-after-manifest", "orphan-remove", "compact-after-orphans",
	"tomb-after-log", "tomb-after-manifest", "log-gc-before-rename", "log-gc-before-dirsync", "log-gc-segment",
	"rebuild-start", "rebuild-spill", "rebuild-before-manifest",
}

type ledger struct {
	acked  map[uint64]evRef
	gone   map[uint64]bool
	unsure map[string][]uint64
}

type evRef struct {
	site string
	old  bool
}

func newLedger() *ledger {
	return &ledger{acked: map[uint64]evRef{}, gone: map[uint64]bool{}, unsure: map[string][]uint64{}}
}

func parseLine(l *ledger, line string, hits map[string]int) {
	f := strings.Fields(line)
	if len(f) == 0 {
		return
	}
	switch f[0] {
	case "F":
		hits[f[1]]++
	case "A":
		old := f[2] == "1"
		for _, x := range f[3:] {
			id, _ := strconv.ParseUint(x, 10, 64)
			l.acked[id] = evRef{f[1], old}
		}
	case "I":
		l.unsure[f[1]] = covered(l, f[1])
	case "D":
		for _, id := range covered(l, f[1]) {
			l.gone[id] = true
			delete(l.acked, id)
		}
		delete(l.unsure, f[1])
	}
}

func covered(l *ledger, site string) []uint64 {
	var out []uint64
	for id, r := range l.acked {
		if r.site == site && (site == "doomed" || r.old) {
			out = append(out, id)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func eventID(e store.Event) (uint64, error) {
	id, err := strconv.ParseUint(strings.TrimPrefix(e.Strs[store.DimPath], "/e/"), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("event with foreign path %q", e.Strs[store.DimPath])
	}
	return id, nil
}

// verifyRust opens the directory in the Rust store (as a restart would) and checks exactly-once,
// content, all-or-nothing deletes and that the derived files equal a fresh rebuild (exact SHA-256:
// both sides are Rust-written).
func verifyRust(t *testing.T, rs *Rust, dir string, l *ledger, iter int) map[uint64]int {
	t.Helper()
	if err := rs.Call(map[string]any{"op": "open", "dir": dir, "segment_bytes": 48 << 10}, nil); err != nil {
		t.Fatalf("iter %d: open after crash: %v", iter, err)
	}
	defer rs.Call(map[string]any{"op": "close"}, nil)
	var sc struct {
		Events []store.Event `json:"events"`
	}
	if err := rs.Call(map[string]any{"op": "scan", "site": ""}, &sc); err != nil {
		t.Fatalf("iter %d: scan: %v", iter, err)
	}
	count := map[uint64]int{}
	for _, e := range sc.Events {
		id, err := eventID(e)
		if err != nil {
			t.Fatalf("iter %d: %v", iter, err)
		}
		count[id]++
		if !reflect.DeepEqual(e, crashtest.Event(id, e.Site, true)) && !reflect.DeepEqual(e, crashtest.Event(id, e.Site, false)) {
			t.Fatalf("iter %d: event %d corrupted (or the PCG port differs): %+v\nwant %+v\n  or %+v", iter, id, e,
				crashtest.Event(id, e.Site, true), crashtest.Event(id, e.Site, false))
		}
	}
	for id, n := range count {
		if n != 1 {
			t.Fatalf("iter %d: event %d present %d times", iter, id, n)
		}
		if l.gone[id] {
			t.Fatalf("iter %d: deleted event %d is back", iter, id)
		}
	}
	for site, ids := range l.unsure {
		present := 0
		for _, id := range ids {
			if count[id] > 0 {
				present++
			}
		}
		if present != 0 && present != len(ids) {
			t.Fatalf("iter %d: unfinished delete on %s removed part of its events: %d of %d present", iter, site, present, len(ids))
		}
		if present == 0 {
			for _, id := range ids {
				l.gone[id] = true
				delete(l.acked, id)
			}
		}
		delete(l.unsure, site)
	}
	for id, r := range l.acked {
		if count[id] != 1 {
			t.Fatalf("iter %d: ACKNOWLEDGED event %d (site %s) lost", iter, id, r.site)
		}
	}
	if err := rs.Call(map[string]any{"op": "compact"}, nil); err != nil {
		t.Fatalf("iter %d: compact: %v", iter, err)
	}
	var got struct {
		SHA       map[string]string `json:"sha"`
		Watermark uint64            `json:"watermark"`
	}
	if err := rs.Call(map[string]any{"op": "part_digests"}, &got); err != nil {
		t.Fatal(err)
	}
	var want struct {
		SHA map[string]string `json:"sha"`
	}
	if err := rs.Call(map[string]any{"op": "rebuild_digests", "dir": dir, "up_to": got.Watermark}, &want); err != nil {
		t.Fatalf("iter %d: rebuild digests: %v", iter, err)
	}
	if !reflect.DeepEqual(got.SHA, want.SHA) {
		t.Fatalf("iter %d: derived files differ from a fresh rebuild\n got %v\nwant %v", iter, got.SHA, want.SHA)
	}
	return count
}

// verifyGo opens a copy of the directory with the Go store: it must open without rebuilding and scan
// exactly the events the Rust store did.
func verifyGo(t *testing.T, dir string, want map[uint64]int, iter int) {
	cp := filepath.Join(t.TempDir(), "go-copy")
	copyTree(t, dir, cp)
	s, err := store.Open(cp, store.Options{SegmentBytes: 48 << 10})
	if err != nil {
		t.Fatalf("iter %d: Go cannot open the Rust directory: %v", iter, err)
	}
	defer s.Close()
	if s.Stats().RebuiltOnOpen {
		t.Fatalf("iter %d: Go rebuilt the Rust directory on open", iter)
	}
	got := map[uint64]int{}
	if err := s.Scan("", func(e store.Event) error {
		id, err := eventID(e)
		got[id]++
		return err
	}); err != nil {
		t.Fatalf("iter %d: Go scan of the Rust directory: %v", iter, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("iter %d: Go sees %d events in the Rust directory, Rust %d", iter, len(got), len(want))
	}
	os.RemoveAll(cp)
}

func TestCrashLoopRust(t *testing.T) {
	iters := envInt("CRASH_ITERS", 60)
	seed := uint64(envInt("CRASH_SEED", 1))
	bin := RustBin()
	rs, err := StartRust()
	if err != nil {
		t.Fatal(err)
	}
	defer rs.Close()
	r := rand.New(rand.NewPCG(seed, 7))
	dir := filepath.Join(t.TempDir(), "data")
	l := newLedger()
	hits := map[string]int{}
	kills, pointKills, unhit, totalAcked, goChecks := 0, 0, 0, 0, 0
	for iter := 1; iter <= iters; iter++ {
		if iter%25 == 0 {
			os.RemoveAll(dir)
			l = newLedger()
		}
		cmd := exec.Command(bin, "crashworker", dir, strconv.FormatUint(uint64(iter)*10_000_000, 10))
		spec := ""
		if r.IntN(3) != 0 {
			pool := points
			if only := os.Getenv("CRASH_ONLY"); only != "" {
				pool = nil
				for _, p := range points {
					if strings.HasPrefix(p, only) {
						pool = append(pool, p)
					}
				}
			}
			nth := 1 + r.IntN(6)
			if len(pool) < len(points) {
				nth = 1 + r.IntN(2)
			}
			spec = pool[r.IntN(len(pool))] + ":" + strconv.Itoa(nth)
			cmd.Env = append(os.Environ(), "CRASH_POINT="+spec)
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		var stderr strings.Builder
		cmd.Stderr = &stderr
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		before := 0
		if spec != "" {
			before = hits[strings.Split(spec, ":")[0]]
		}
		done := make(chan struct{})
		var parseErr error
		go func() {
			defer close(done)
			sc := bufio.NewScanner(out)
			sc.Buffer(make([]byte, 1<<20), 1<<24)
			for sc.Scan() {
				parseLine(l, sc.Text(), hits)
				if strings.HasPrefix(sc.Text(), "A ") {
					totalAcked += len(strings.Fields(sc.Text())) - 3
				}
			}
			parseErr = sc.Err()
		}()
		maxRun := 20*time.Millisecond + time.Duration(r.Int64N(int64(400*time.Millisecond)))
		if spec != "" {
			maxRun = 2 * time.Second
		}
		timer := time.AfterFunc(maxRun, func() { cmd.Process.Kill() })
		<-done
		timer.Stop()
		werr := cmd.Wait()
		if ee, ok := werr.(*exec.ExitError); !ok || ee.Sys() == nil || ee.ExitCode() != -1 {
			t.Fatalf("iter %d spec %q: worker did not die by a signal: %v\nstderr: %s", iter, spec, werr, stderr.String())
		}
		if parseErr != nil {
			t.Fatal(parseErr)
		}
		kills++
		if spec != "" {
			// Counted per run (Go's crashtest checks whether the point was ever hit, which counts a
			// spec as reached when an earlier run reached it).
			if hits[strings.Split(spec, ":")[0]] > before {
				pointKills++
			} else {
				unhit++
			}
		}
		count := verifyRust(t, rs, dir, l, iter)
		if iter%10 == 0 {
			verifyGo(t, dir, count, iter)
			goChecks++
		}
	}
	var names []string
	for _, p := range points {
		names = append(names, fmt.Sprintf("%s=%d", p, hits[p]))
	}
	t.Logf("%d kills (%d with a failpoint spec, %d specs never reached), %d acked events checked, %d Go cross-opens",
		kills, pointKills+unhit, unhit, totalAcked, goChecks)
	t.Logf("failpoint kills: %s", strings.Join(names, " "))
}
