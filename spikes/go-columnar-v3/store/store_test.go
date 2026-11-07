package store

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const day2025 = int64(1740787200000000) // 2025-03-01 UTC

func ev(site string, ts int64, user byte, path string) Event {
	e := Event{Site: site, TS: ts}
	e.User[0] = user
	e.Strs[DimPath] = path
	return e
}

func TestSessionsBasic(t *testing.T) {
	s := openT(t, t.TempDir(), Options{})
	defer s.Close()
	const m = int64(60_000_000)
	evs := []Event{
		ev("a", day2025, 1, "/x"),
		ev("a", day2025+30*m, 1, "/y"),   // gap exactly 30m: same session
		ev("a", day2025+60*m+1, 1, "/z"), // 30m+1us: new session, a bounce
		ev("a", day2025, 2, "/x"),
	}
	if err := s.Append(evs); err != nil {
		t.Fatal(err)
	}
	for round := 0; round < 2; round++ {
		rows, err := s.Query(Query{Site: "a", From: day2025, To: day2025 + dayUS})
		if err != nil {
			t.Fatal(err)
		}
		want := Row{Pageviews: 4, Visitors: 2, Sessions: 3, Bounces: 2, DurationUS: 30 * m}
		if rows[0] != want {
			t.Fatalf("round %d: got %+v want %+v", round, rows[0], want)
		}
		if err := s.Compact(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCrossMidnightStitch(t *testing.T) {
	s := openT(t, t.TempDir(), Options{})
	defer s.Close()
	const m = int64(60_000_000)
	mid := day2025 + dayUS
	evs := []Event{ev("a", mid-10*m, 1, "/in"), ev("a", mid+10*m, 1, "/out"), ev("a", mid+dayUS+10*m, 1, "/next")}
	if err := s.Append(evs[:1]); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(evs[1:]); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		rows, err := s.Query(Query{Site: "a", From: day2025, To: day2025 + 3*dayUS, GroupBy: "entry_page"})
		if err != nil {
			t.Fatal(err)
		}
		// the 10m after next midnight is a day later: a separate session
		want := []Row{
			{Key: "/in", Pageviews: 2, Visitors: 1, Sessions: 1, DurationUS: 20 * m},
			{Key: "/next", Pageviews: 1, Visitors: 1, Sessions: 1, Bounces: 1},
		}
		if !reflect.DeepEqual(rows, want) {
			t.Fatalf("got %+v want %+v", rows, want)
		}
	}
	check()
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	check()
}

func TestFunnelRetentionRealtime(t *testing.T) {
	s := openT(t, t.TempDir(), Options{})
	defer s.Close()
	a := ev("a", day2025, 1, "/a")
	b := ev("a", day2025+1000, 1, "/b")
	c := ev("a", day2025+2000, 1, "/a")
	c2 := ev("a", day2025, 2, "/b")
	if err := s.Append([]Event{a, b, c, c2}); err != nil {
		t.Fatal(err)
	}
	f := func(v string) FunnelStep {
		return FunnelStep{Type: "pageview", Filters: []Filter{{Dim: "path", Op: "eq", Values: []string{v}}}}
	}
	got, err := s.Funnel(FunnelQuery{Site: "a", From: day2025, To: day2025 + dayUS, Steps: []FunnelStep{f("/a"), f("/b"), f("/a"), f("/b")}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, []int64{1, 1, 1, 0}) {
		t.Fatalf("funnel %v", got)
	}
	n, err := s.Realtime("a", day2025+1000)
	if err != nil || n != 2 {
		t.Fatalf("realtime %d %v", n, err)
	}
}

func TestDeleteAndRetentionSurviveRestart(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{NoCompressLog: true})
	r := rand.New(rand.NewPCG(1, 2))
	if err := s.Append(tinyEvents(r, 500, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(tinyEvents(r, 500, "b", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(tinyEvents(r, 100, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteSite("a"); err != nil {
		t.Fatal(err)
	}
	// a new life for site a
	if err := s.Append([]Event{ev("a", day2025, 9, "/new")}); err != nil {
		t.Fatal(err)
	}
	if err := s.DropBefore("b", DayOf(day2025)+1); err != nil {
		t.Fatal(err)
	}
	check := func(s *Store) {
		t.Helper()
		n := 0
		if err := s.Scan("a", func(e Event) error {
			n++
			if e.Strs[DimPath] != "/new" {
				t.Fatalf("deleted event visible: %+v", e)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Fatalf("site a has %d events", n)
		}
		s.Scan("b", func(e Event) error {
			if DayOf(e.TS) < DayOf(day2025)+1 {
				t.Fatalf("dropped day visible: %+v", e)
			}
			return nil
		})
	}
	check(s)
	s.Close()
	s = openT(t, dir, Options{NoCompressLog: true})
	check(s)
	if err := s.Rebuild(); err != nil {
		t.Fatal(err)
	}
	check(s)
	assertDerivedEqualRebuild(t, s, dir)
	s.Close()
}

func assertDerivedEqualRebuild(t *testing.T, s *Store, dir string) {
	t.Helper()
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	got, w, err := s.PartDigests()
	if err != nil {
		t.Fatal(err)
	}
	want, err := RebuildDigests(s.fs, dir, w)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("derived files differ from a fresh rebuild:\n got %v\nwant %v", got, want)
	}
}

func TestDerivedEqualsRebuildAcrossManyCompactions(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{SegmentBytes: 16 << 10})
	defer s.Close()
	r := rand.New(rand.NewPCG(3, 4))
	for i := 0; i < 30; i++ {
		if err := s.Append(tinyEvents(r, 50+r.IntN(200), []string{"a", "b"}[r.IntN(2)], day2025)); err != nil {
			t.Fatal(err)
		}
		if r.IntN(3) == 0 {
			if err := s.Compact(); err != nil {
				t.Fatal(err)
			}
		}
	}
	assertDerivedEqualRebuild(t, s, dir)
}

// Rebuild with so little buffer that every day spills, several times, must give the same bytes, and
// leave nothing behind. A delete in the log has to apply to spilled frames too.
func TestRebuildSpills(t *testing.T) {
	defer func() { RebuildBufferBytes, RebuildInflightBytes = 32<<20, 64<<20 }()
	for _, cfg := range [][2]int{{1, 1}, {1 << 10, 1}, {64 << 10, 16 << 10}, {32 << 20, 64 << 20}} {
		RebuildBufferBytes, RebuildInflightBytes = cfg[0], cfg[1]
		dir := t.TempDir()
		s := openT(t, dir, Options{SegmentBytes: 16 << 10})
		r := rand.New(rand.NewPCG(3, 5))
		for i := 0; i < 20; i++ {
			if err := s.Append(tinyEvents(r, 200, []string{"a", "b"}[r.IntN(2)], day2025+int64(i%4)*dayUS)); err != nil {
				t.Fatal(err)
			}
			if i == 10 {
				if err := s.DropBefore("a", DayOf(day2025)+1); err != nil {
					t.Fatal(err)
				}
			}
			if r.IntN(4) == 0 {
				if err := s.Compact(); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := s.Compact(); err != nil {
			t.Fatal(err)
		}
		q := Query{Site: "b", From: day2025 - dayUS, To: day2025 + 8*dayUS, GroupBy: "time:day", Metrics: MAll}
		want, err := s.Query(q)
		if err != nil {
			t.Fatal(err)
		}
		assertDerivedEqualRebuild(t, s, dir)
		if err := s.Rebuild(); err != nil {
			t.Fatalf("buffer %d: %v", cfg[0], err)
		}
		got, err := s.Query(q)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("buffer %d: results differ after a rebuild", cfg[0])
		}
		if names, _ := filepath.Glob(filepath.Join(dir, "tmp", "*")); len(names) > 0 {
			t.Fatalf("spill files left: %v", names)
		}
		s.Close()
	}
}

// Found by the differential at 150 seeds. With a selective filter, a group column is decoded at the
// selected rows only, and the other rows hold whatever the pooled buffer had: here codes of a day with
// many property strings, too large for the next day's table.
func TestPropGroupWithSparseFilter(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{})
	defer s.Close()
	var evs []Event
	for day := int64(0); day < 2; day++ {
		for i := 0; i < 4000; i++ {
			e := Event{Site: "a", Type: TypePageview, TS: day2025 + day*dayUS + int64(i)*1000}
			e.User[0], e.User[1] = byte(i), byte(i>>8)
			e.Strs[DimPath] = "/common"
			if int64(i)%100 == day*50 {
				e.Strs[DimPath] = "/rare"
			}
			if day == 0 {
				e.Strs[DimProps] = fmt.Sprintf(`{"plan":"p%d"}`, i%1000)
			} else {
				e.Strs[DimProps] = fmt.Sprintf(`{"plan":"q%d"}`, i%3) // packed, not constant
			}
			evs = append(evs, e)
		}
	}
	if err := s.Append(evs); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	q := Query{Site: "a", From: day2025, To: day2025 + 2*dayUS, GroupBy: "prop:plan", Metrics: MPageviews,
		Filters: []Filter{{Dim: "path", Op: "eq", Values: []string{"/rare"}}}}
	all := q
	all.Filters = nil
	cAll, err := s.compile(all)
	if err != nil {
		t.Fatal(err)
	}
	cq, err := s.compile(q)
	if err != nil {
		t.Fatal(err)
	}
	sn, views, err := s.snapshotRead("a")
	if err != nil {
		t.Fatal(err)
	}
	defer sn.release()
	if len(views) != 2 {
		t.Fatalf("%d views", len(views))
	}
	st, err := s.stitchFor("a", views)
	if err != nil {
		t.Fatal(err)
	}
	// One goroutine, in this order: the pooled buffer goes from day 0 to day 1.
	for run := 0; run < 30; run++ {
		if _, err := scanView(cAll, views[0], st, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := scanView(cq, views[1], st, nil); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	var n int64
	for _, r := range rows {
		n += r.Pageviews
	}
	if n != 80 {
		t.Fatalf("got %d pageviews, want 80", n)
	}
}

func TestCorruptPartIsDetectedAndRepaired(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{})
	r := rand.New(rand.NewPCG(5, 6))
	if err := s.Append(tinyEvents(r, 2000, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	q := Query{Site: "a", From: day2025, To: day2025 + 4*dayUS}
	want, err := s.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	matches, _ := filepath.Glob(filepath.Join(dir, "parts", "*", "*.col"))
	if len(matches) == 0 {
		t.Fatal("no parts")
	}
	b, _ := os.ReadFile(matches[0])
	b[len(b)-20] ^= 0x40
	if err := os.WriteFile(matches[0], b, 0o644); err != nil {
		t.Fatal(err)
	}
	s = openT(t, dir, Options{})
	defer s.Close()
	_, err = s.Query(q)
	if !errors.Is(err, ErrPartCorrupt) {
		// the flipped section may be one this query does not read; force them all
		err = s.Scan("a", func(Event) error { return nil })
		if !errors.Is(err, ErrPartCorrupt) {
			t.Fatalf("expected ErrPartCorrupt, got %v", err)
		}
	}
	if err := s.Repair(); err != nil {
		t.Fatal(err)
	}
	got, err := s.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after repair: %+v want %+v", got, want)
	}
}

func TestLogCorruptionFailsClosed(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{SegmentBytes: 1 << 10, NoCompressLog: true})
	r := rand.New(rand.NewPCG(5, 7))
	for i := 0; i < 10; i++ {
		if err := s.Append(tinyEvents(r, 50, "a", day2025)); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	segs, _ := filepath.Glob(filepath.Join(dir, "log", "*.seg"))
	if len(segs) < 3 {
		t.Fatalf("want several segments, have %d", len(segs))
	}
	b, _ := os.ReadFile(segs[0])
	saved := append([]byte(nil), b...)
	b[segHeaderSize+40] ^= 1
	os.WriteFile(segs[0], b, 0o644)
	if _, err := Open(dir, Options{NoCompressLog: true}); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("flipped sealed segment: %v", err)
	}
	os.WriteFile(segs[0], saved, 0o644)
	os.Remove(segs[1])
	if _, err := Open(dir, Options{NoCompressLog: true}); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("missing segment: %v", err)
	}
}

// Concurrent readers during ingest, compaction, rebuild and retention: run with -race. Each query
// must see a consistent state: group sums equal totals, and counts never shrink without a delete.
func TestConcurrentReadersDuringIngestAndCompaction(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{SegmentBytes: 64 << 10, CacheBytes: 2 << 20})
	defer s.Close()
	var stop atomic.Bool
	var wg sync.WaitGroup
	var acked atomic.Int64
	for w := 0; w < 3; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			r := rand.New(rand.NewPCG(uint64(w), 9))
			for !stop.Load() {
				evs := tinyEvents(r, 50, "a", day2025)
				for i := range evs {
					evs[i].Type = TypePageview
					evs[i].Strs[DimEventName] = ""
				}
				if err := s.Append(evs); err != nil {
					t.Error(err)
					return
				}
				acked.Add(50)
			}
		}(w)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for !stop.Load() {
			var err error
			if i%7 == 6 {
				err = s.Rebuild()
			} else {
				err = s.Compact()
			}
			if err != nil {
				t.Error(err)
				return
			}
			i++
			time.Sleep(5 * time.Millisecond)
		}
	}()
	q := Query{Site: "a", From: day2025, To: day2025 + 4*dayUS}
	for rd := 0; rd < 4; rd++ {
		wg.Add(1)
		go func(rd int) {
			defer wg.Done()
			var last int64
			for !stop.Load() {
				before := acked.Load()
				rows, err := s.Query(q)
				if err != nil {
					t.Error(err)
					return
				}
				if rows[0].Pageviews < last || rows[0].Pageviews < before {
					t.Errorf("reader %d: pageviews %d, previous %d, acked before query %d", rd, rows[0].Pageviews, last, before)
					return
				}
				last = rows[0].Pageviews
				gq := q
				gq.GroupBy = []string{"path", "entry_page", "time:hour", "country"}[rd]
				groups, err := s.Query(gq)
				if err != nil {
					t.Error(err)
					return
				}
				var sum int64
				for _, g := range groups {
					sum += g.Pageviews
				}
				if sum < rows[0].Pageviews {
					t.Errorf("reader %d: group sum %d < earlier total %d", rd, sum, rows[0].Pageviews)
					return
				}
				if _, err := s.Funnel(FunnelQuery{Site: "a", From: q.From, To: q.To, Steps: []FunnelStep{{Type: "pageview"}}}); err != nil {
					t.Error(err)
					return
				}
			}
		}(rd)
	}
	dur := 3 * time.Second
	if d := os.Getenv("RACE_SECONDS"); d != "" {
		x, _ := time.ParseDuration(d + "s")
		dur = x
	}
	time.Sleep(dur)
	stop.Store(true)
	wg.Wait()
	rows, err := s.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	if rows[0].Pageviews != acked.Load() {
		t.Fatalf("final pageviews %d, acked %d", rows[0].Pageviews, acked.Load())
	}
	assertDerivedEqualRebuild(t, s, dir)
}

// TestDeleteErasesBytes: after DeleteSite + GCLog no byte of the site's events is on disk, compressed
// or not (the tombstone keeps only the site's name).
func TestDeleteErasesBytes(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{SegmentBytes: 4 << 10})
	const secret = "/secret-page-of-doomed-site"
	r := rand.New(rand.NewPCG(1, 1))
	for i := 0; i < 20; i++ {
		evs := tinyEvents(r, 40, "doomed", day2025)
		for k := range evs {
			evs[k].Strs[DimPath] = secret
		}
		if err := s.Append(evs); err != nil {
			t.Fatal(err)
		}
		if err := s.Append(tinyEvents(r, 40, "keep", day2025)); err != nil {
			t.Fatal(err)
		}
		if i%6 == 0 {
			if err := s.Compact(); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := s.DeleteSite("doomed"); err != nil {
		t.Fatal(err)
	}
	if err := s.GCLog(); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	assertDerivedEqualRebuild(t, s, dir)
	s.Close()
	err := filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err != nil || fi.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if filepath.Ext(p) == ".zst" {
			if b, err = zstdDecPool.Get().(interface {
				DecodeAll([]byte, []byte) ([]byte, error)
			}).DecodeAll(b, nil); err != nil {
				return err
			}
		}
		if bytes.Contains(b, []byte(secret)) {
			t.Errorf("%s still holds the deleted data", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// TestTiesAcrossCompaction: rows with the same user and timestamp keep arrival order whether they are
// in a part, the tail, or both, and the merged result is byte-identical to a rebuild.
func TestTiesAcrossCompaction(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{})
	defer s.Close()
	mk := func(path string) []Event {
		e := Event{Site: "a", TS: day2025 + hourUS}
		e.User[0] = 7
		e.Strs[DimPath] = path
		return []Event{e}
	}
	q := Query{Site: "a", From: day2025, To: day2025 + dayUS}
	check := func(stage string) {
		t.Helper()
		for dim, want := range map[string]string{"entry_page": "/first", "exit_page": "/last"} {
			q.GroupBy = dim
			rows, err := s.Query(q)
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != 1 || rows[0].Key != want {
				t.Fatalf("%s: %s: %+v, want %s", stage, dim, rows, want)
			}
		}
	}
	for _, step := range []string{"/first", "/mid"} {
		if err := s.Append(mk(step)); err != nil {
			t.Fatal(err)
		}
		if err := s.Compact(); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Append(mk("/last")); err != nil {
		t.Fatal(err)
	}
	check("part+tail")
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	check("parts")
	got, w, err := s.PartDigests()
	if err != nil {
		t.Fatal(err)
	}
	want, err := RebuildDigests(s.fs, dir, w)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("compacted parts differ from a rebuild: %v vs %v", got, want)
	}
}

// TestFunnelAcrossMidnight: step 1 before a UTC midnight and step 2 after it, in one session.
func TestFunnelAcrossMidnight(t *testing.T) {
	s := openT(t, t.TempDir(), Options{})
	defer s.Close()
	mk := func(ts int64, path string) Event {
		e := Event{Site: "a", TS: ts}
		e.User[0] = 7
		e.Strs[DimPath] = path
		return e
	}
	if err := s.Append([]Event{mk(day2025+dayUS-300_000_000, "/a"), mk(day2025+dayUS+300_000_000, "/b")}); err != nil {
		t.Fatal(err)
	}
	q := FunnelQuery{Site: "a", From: day2025, To: day2025 + 2*dayUS, Steps: []FunnelStep{
		{Type: "pageview", Filters: []Filter{{Dim: "path", Op: "eq", Values: []string{"/a"}}}},
		{Type: "pageview", Filters: []Filter{{Dim: "path", Op: "eq", Values: []string{"/b"}}}},
	}}
	for _, stage := range []string{"tail", "parts"} {
		got, err := s.Funnel(q)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, []int64{1, 1}) {
			t.Fatalf("%s: funnel %v, want [1 1]", stage, got)
		}
		if err := s.Compact(); err != nil {
			t.Fatal(err)
		}
	}
}

// TestPartBitFlipsAreDetected: a flipped bit anywhere in a part file must surface as ErrPartCorrupt
// when the file is opened or its sections read. No byte of the format may go unchecked.
func TestPartBitFlipsAreDetected(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{})
	r := rand.New(rand.NewPCG(9, 9))
	if err := s.Append(tinyEvents(r, 400, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	s.Close()
	matches, _ := filepath.Glob(filepath.Join(dir, "parts", "*", "*.col"))
	if len(matches) == 0 {
		t.Fatal("no parts")
	}
	orig, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "x.col")
	readAll := func() error {
		p, err := openPart(OSFS, path, 1, nil)
		if err != nil {
			return err
		}
		defer p.f.Close()
		buf := &blockBuf{}
		for i := range p.v3.secs {
			if _, err := p.readSec(i, buf); err != nil {
				return err
			}
		}
		return nil
	}
	for off := range orig {
		b := append([]byte(nil), orig...)
		b[off] ^= 1 << r.IntN(8)
		if err := os.WriteFile(path, b, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := readAll(); !errors.Is(err, ErrPartCorrupt) {
			t.Fatalf("flip at offset %d of %d: got %v, want ErrPartCorrupt", off, len(orig), err)
		}
	}
}
