package store

import (
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// plLedger tracks what must survive.
type plLedger struct {
	acked  map[uint64]string // id -> site, must be present
	gone   map[uint64]bool
	unsure map[string][]uint64 // site -> events of an unacknowledged delete
}

func plEvent(id uint64, site string) Event {
	r := rand.New(rand.NewPCG(id, 3))
	e := Event{Site: site, TS: day2025 + r.Int64N(4*dayUS)}
	e.User[0] = byte(r.IntN(8))
	e.Strs[DimPath] = "/e/" + strconv.FormatUint(id, 10)
	return e
}

func plVerify(t *testing.T, fs FS, dir string, l *plLedger, tag string) *Store {
	t.Helper()
	s, err := Open(dir, Options{FS: fs, SegmentBytes: 2 << 10})
	if err != nil {
		t.Fatalf("%s: open: %v", tag, err)
	}
	// Self-healing must not hide an ordering bug: every file the manifest names has to be durable.
	if s.Stats().RebuiltOnOpen {
		t.Fatalf("%s: derived files were lost: the manifest became durable before them", tag)
	}
	count := map[uint64]int{}
	err = s.Scan("", func(e Event) error {
		id, err := strconv.ParseUint(strings.TrimPrefix(e.Strs[DimPath], "/e/"), 10, 64)
		if err != nil {
			return err
		}
		count[id]++
		if want := plEvent(id, e.Site); !reflect.DeepEqual(want, e) {
			return fmt.Errorf("event %d changed: %+v", id, e)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("%s: scan: %v", tag, err)
	}
	for id, n := range count {
		if n != 1 {
			t.Fatalf("%s: event %d present %d times", tag, id, n)
		}
		if l.gone[id] {
			t.Fatalf("%s: deleted event %d came back", tag, id)
		}
	}
	for site, ids := range l.unsure {
		have := 0
		for _, id := range ids {
			have += count[id]
		}
		if have != 0 && have != len(ids) {
			t.Fatalf("%s: unacknowledged delete of %s applied partially: %d of %d", tag, site, have, len(ids))
		}
		if have == 0 {
			for _, id := range ids {
				l.gone[id] = true
				delete(l.acked, id)
			}
		}
		delete(l.unsure, site)
	}
	for id := range l.acked {
		if count[id] != 1 {
			t.Fatalf("%s: acknowledged event %d lost", tag, id)
		}
	}
	if names, err := fs.ReadDir(dir + "/tmp"); err == nil && len(names) > 0 {
		t.Fatalf("%s: rebuild leftovers after Open: %v", tag, names)
	}
	if err := s.Compact(); err != nil {
		t.Fatalf("%s: compact: %v", tag, err)
	}
	got, w, err := s.PartDigests()
	if err != nil {
		t.Fatalf("%s: %v", tag, err)
	}
	want, err := RebuildDigests(fs, dir, w)
	if err != nil {
		t.Fatalf("%s: rebuild digests: %v", tag, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s: derived files differ from a fresh rebuild: got %v want %v", tag, got, want)
	}
	return s
}

// plWorkload runs operations until the filesystem dies or the budget ends.
func plWorkload(s *Store, r *rand.Rand, l *plLedger, next *uint64, steps int) {
	for i := 0; i < steps; i++ {
		switch x := r.IntN(12); {
		case x < 7:
			site := []string{"a", "b"}[r.IntN(2)]
			evs := make([]Event, 1+r.IntN(30))
			ids := make([]uint64, len(evs))
			for k := range evs {
				*next++
				ids[k] = *next
				evs[k] = plEvent(*next, site)
			}
			if err := s.Append(evs); err != nil {
				return
			}
			for _, id := range ids {
				l.acked[id] = site
			}
		case x < 9:
			if err := s.Compact(); err != nil {
				return
			}
		case x == 9:
			var ids []uint64
			for id, st := range l.acked {
				if st == "b" {
					ids = append(ids, id)
				}
			}
			l.unsure["b"] = ids
			if err := s.DeleteSite("b"); err != nil {
				return
			}
			for _, id := range ids {
				l.gone[id] = true
				delete(l.acked, id)
			}
			delete(l.unsure, "b")
		case x == 10:
			if err := s.GCLog(); err != nil {
				return
			}
		case x == 11:
			if err := s.Rebuild(); err != nil {
				return
			}
		}
	}
}

// TestPowerLoss: random workload, power cut after a random number of filesystem operations, reboot
// into what the disk holds, verify. Unlike kill -9 this drops unsynced data and directory entries.
func TestPowerLoss(t *testing.T) {
	iters := 400
	if v := os.Getenv("POWERLOSS_ITERS"); v != "" {
		iters, _ = strconv.Atoi(v)
	}
	seed0 := uint64(1)
	if v := os.Getenv("POWERLOSS_SEED"); v != "" {
		seed0, _ = strconv.ParseUint(v, 10, 64)
	}
	for it := 0; it < iters; it++ {
		seed := seed0 + uint64(it)
		r := rand.New(rand.NewPCG(seed, 5))
		fs := newCrashFS(seed)
		// Day-at-a-time rebuild: often spilling, sometimes with one day in flight.
		RebuildBufferBytes = []int{256, 4 << 10, 32 << 20}[it%3]
		RebuildInflightBytes = []int{1, 64 << 20}[it%2]
		defer func() { RebuildBufferBytes, RebuildInflightBytes = 32<<20, 64<<20 }()
		l := &plLedger{acked: map[uint64]string{}, gone: map[uint64]bool{}, unsure: map[string][]uint64{}}
		var next uint64
		const dir = "/db"
		fs.MkdirAll(dir)
		// several power cuts on the same disk
		for cut := 0; cut < 5; cut++ {
			tag := fmt.Sprintf("seed %d cut %d", seed, cut)
			fs.opsLeft = 1 + r.IntN(400)
			s, err := Open(dir, Options{FS: fs, SegmentBytes: 2 << 10})
			if err == nil {
				plWorkload(s, r, l, &next, 40)
				fs.mu.Lock()
				fs.crashed = true
				fs.mu.Unlock()
				s.Close() // whatever it does now cannot reach the disk
			}
			fs = fs.reboot()
			s = plVerify(t, fs, dir, l, tag)
			if err := s.Close(); err != nil {
				t.Fatalf("%s: close: %v", tag, err)
			}
			fs = fs.reboot()
		}
	}
}

// TestIOErrors: an I/O error at any point may fail the operation, must never ack falsely, and after a
// restart the state must be consistent. A failed WAL fsync stops the store (no retry after fsyncgate).
func TestIOErrors(t *testing.T) {
	iters := 300
	if v := os.Getenv("POWERLOSS_ITERS"); v != "" {
		iters, _ = strconv.Atoi(v)
	}
	for it := 0; it < iters; it++ {
		seed := uint64(it) + 1
		r := rand.New(rand.NewPCG(seed, 8))
		fs := newCrashFS(seed)
		l := &plLedger{acked: map[uint64]string{}, gone: map[uint64]bool{}, unsure: map[string][]uint64{}}
		var next uint64
		const dir = "/db"
		fs.MkdirAll(dir)
		fs.eioLeft = 1 + r.IntN(400)
		s, err := Open(dir, Options{FS: fs, SegmentBytes: 2 << 10})
		if err == nil {
			plWorkload(s, r, l, &next, 40)
			s.Close()
		}
		fs.eioLeft = -1
		fs = fs.reboot()
		s = plVerify(t, fs, dir, l, fmt.Sprintf("eio seed %d", seed))
		s.Close()
	}
}
