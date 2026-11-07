package crashtest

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
	"sync"
	"testing"
	"time"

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
	mu     sync.Mutex
	acked  map[uint64]evRef    // acknowledged and expected to be alive
	gone   map[uint64]bool     // certainly deleted
	unsure map[string][]uint64 // site: the events an unfinished delete may or may not have removed
	maxID  uint64
}

type evRef struct {
	site string
	old  bool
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

// covered lists alive events a delete on site removes.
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

func buildWorker(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "crashworker")
	c := exec.Command("go", "build", "-o", bin, "github.com/Dimirolz/humble/spikes/go-columnar-v3/cmd/crashworker")
	c.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	return bin
}

// verify opens the store (as a restart would) and checks exactly-once, content, and that derived files
// equal a fresh rebuild. It may complete an unfinished delete's bookkeeping.
func verify(t *testing.T, dir string, l *ledger, iter int) (acked, seen int) {
	t.Helper()
	s, err := store.Open(dir, store.Options{SegmentBytes: 48 << 10})
	if err != nil {
		t.Fatalf("iter %d: open after crash: %v", iter, err)
	}
	defer s.Close()
	count := map[uint64]int{}
	var bad error
	err = s.Scan("", func(e store.Event) error {
		id, perr := strconv.ParseUint(strings.TrimPrefix(e.Strs[store.DimPath], "/e/"), 10, 64)
		if perr != nil {
			return fmt.Errorf("event with foreign path %q", e.Strs[store.DimPath])
		}
		count[id]++
		// content must be exactly what was sent, whichever way the event is classified
		a := Event(id, e.Site, true)
		b := Event(id, e.Site, false)
		if !reflect.DeepEqual(e, a) && !reflect.DeepEqual(e, b) {
			bad = fmt.Errorf("event %d corrupted: %+v", id, e)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("iter %d: scan: %v", iter, err)
	}
	if bad != nil {
		t.Fatalf("iter %d: %v", iter, bad)
	}
	for id, n := range count {
		if n != 1 {
			t.Fatalf("iter %d: event %d present %d times", iter, id, n)
		}
		if l.gone[id] {
			t.Fatalf("iter %d: deleted event %d is back", iter, id)
		}
	}
	// An unfinished delete must be all or nothing.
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
	if err := s.Compact(); err != nil {
		t.Fatalf("iter %d: compact: %v", iter, err)
	}
	got, w, err := s.PartDigests()
	if err != nil {
		t.Fatal(err)
	}
	want, err := store.RebuildDigests(nil, dir, w)
	if err != nil {
		t.Fatalf("iter %d: rebuild digests: %v", iter, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("iter %d: derived files differ from a fresh rebuild\n got %v\nwant %v", iter, got, want)
	}
	return len(l.acked), len(count)
}

// TestCrashLoop runs ingest + compaction, kills it at random times or at named failpoints, restarts.
func TestCrashLoop(t *testing.T) {
	iters := 60
	if v := os.Getenv("CRASH_ITERS"); v != "" {
		iters, _ = strconv.Atoi(v)
	}
	seed := uint64(1)
	if v := os.Getenv("CRASH_SEED"); v != "" {
		seed, _ = strconv.ParseUint(v, 10, 64)
	}
	bin := buildWorker(t)
	r := rand.New(rand.NewPCG(seed, 7))
	root := t.TempDir()
	dir := filepath.Join(root, "data")
	l := &ledger{acked: map[uint64]evRef{}, gone: map[uint64]bool{}, unsure: map[string][]uint64{}}
	hits := map[string]int{}
	kills, pointKills, unhit := 0, 0, 0
	var totalAcked int
	for iter := 1; iter <= iters; iter++ {
		// Start over now and then: long histories are slow to verify.
		if iter%25 == 0 {
			os.RemoveAll(dir)
			l = &ledger{acked: map[uint64]evRef{}, gone: map[uint64]bool{}, unsure: map[string][]uint64{}}
		}
		cmd := exec.Command(bin, dir, strconv.FormatUint(uint64(iter)*10_000_000, 10))
		spec := ""
		if r.IntN(3) != 0 {
			pool := points
			if only := os.Getenv("CRASH_ONLY"); only != "" { // e.g. CRASH_ONLY=rebuild- to target a few points
				pool = nil
				for _, p := range points {
					if strings.HasPrefix(p, only) {
						pool = append(pool, p)
					}
				}
			}
			nth := 1 + r.IntN(6)
			if len(pool) < len(points) {
				nth = 1 + r.IntN(2) // targeted points may be reached only once or twice per run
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
		// A hard ceiling on run time, for failpoints that are not hit.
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
			if _, ok := hits[strings.Split(spec, ":")[0]]; ok {
				pointKills++
			} else {
				unhit++
			}
		}
		verify(t, dir, l, iter)
	}
	var names []string
	for _, p := range points {
		names = append(names, fmt.Sprintf("%s=%d", p, hits[p]))
	}
	t.Logf("%d kills, %d acked events checked over the run", kills, totalAcked)
	t.Logf("failpoint kills: %s", strings.Join(names, " "))
}
