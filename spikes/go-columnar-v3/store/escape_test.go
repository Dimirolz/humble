package store

import (
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Tests added after the final mutation matrix: each covers a check that no other test reached.

// shortSpillFS returns spill files without their last frame, as a lost write would leave them.
type shortSpillFS struct {
	FS
	hit int
}

func (f *shortSpillFS) ReadFile(p string) ([]byte, error) {
	b, err := f.FS.ReadFile(p)
	if err != nil || !strings.HasSuffix(p, ".spill") {
		return b, err
	}
	n := 0 // keep whole frames only, so the frame parser alone sees nothing wrong
	for n+4 <= len(b) {
		m := 4 + int(uint32(b[n])|uint32(b[n+1])<<8|uint32(b[n+2])<<16|uint32(b[n+3])<<24)
		if n+m >= len(b) {
			break
		}
		n += m
	}
	f.hit++
	return b[:n], nil
}

func TestRebuildRefusesShortSpillFile(t *testing.T) {
	defer func() { RebuildBufferBytes, RebuildInflightBytes = 32<<20, 64<<20 }()
	RebuildBufferBytes, RebuildInflightBytes = 1<<10, 1
	dir := t.TempDir()
	fs := &shortSpillFS{FS: OSFS}
	s := openT(t, dir, Options{FS: fs, SegmentBytes: 16 << 10})
	defer s.Close()
	r := rand.New(rand.NewPCG(9, 9))
	for i := 0; i < 10; i++ {
		if err := s.Append(tinyEvents(r, 200, "a", day2025+int64(i%3)*dayUS)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	err := s.Rebuild()
	if fs.hit == 0 {
		t.Fatal("no spill file was read: the test does not reach the check")
	}
	if !errors.Is(err, ErrCorrupt) {
		t.Fatalf("rebuild over a short spill file: %v, want ErrCorrupt", err)
	}
}

// A code column decoded at the selected rows only must still be checked against its dictionary.
func TestSparseDecodeChecksCodes(t *testing.T) {
	evs := goldenEvents()
	for i := range evs {
		evs[i].Strs[DimCountry] = "common"
	}
	for i := range evs {
		if DayOf(evs[i].TS) == DayOf(day2025) {
			evs[i].Strs[DimCountry] = "rare"
			break
		}
	}
	v := newMerged(DayOf(day2025), nil, buildMem("golden", evs, DayOf(day2025)).snap())
	old := DefaultCodec
	DefaultCodec = CodecPacked
	b, err := encodePart("golden", v, PartVersion)
	DefaultCodec = old
	if err != nil {
		t.Fatal(err)
	}
	p0, err := parsePartHeader(b, int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	bad := make([]uint32, p0.v3.blocks[0].rows)
	for i := range bad {
		bad[i] = 1<<20 + uint32(i%7) // far past the path dictionary; varied, so it stays bit-packed
	}
	b = replaceSectionV3(b, p0, p0.v3.blockSec(0, cDim0+DimPath), encodeU32s(nil, bad, CodecPacked))
	fs := newCrashFS(1)
	fs.MkdirAll("/p")
	x, _ := fs.Create("/p/f.col")
	x.Write(b)
	p, err := openPart(fs, "/p/f.col", 1, newColCache(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	var dv dayView = p
	st, err := buildStitch([]dayView{dv})
	if err != nil {
		t.Fatal(err)
	}
	c := &compiled{q: Query{Site: "golden", From: day2025 + 1, To: day2025 + dayUS, GroupBy: "path"}, metrics: MAll, sessions: true}
	c.loc = mustLoc("UTC")
	c.q.Filters = []Filter{{Dim: "country", Op: "eq", Values: []string{"rare"}}}
	_, err = scanView(c, dv, st, nil)
	t.Logf("scan: %v", err)
	if !errors.Is(err, ErrPartCorrupt) {
		t.Fatalf("scan with out-of-range codes at the selected rows: %v, want ErrPartCorrupt", err)
	}
}

// Log GC rewrites compressed segments; they must keep the checksum trailer, or scrub falls back to
// decompressing them all.
func TestLogGCKeepsTrailers(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{SegmentBytes: 4 << 10})
	defer s.Close()
	r := rand.New(rand.NewPCG(4, 4))
	for i := 0; i < 20; i++ {
		for _, site := range []string{"doomed", "keep"} {
			if err := s.Append(tinyEvents(r, 40, site, day2025)); err != nil {
				t.Fatal(err)
			}
		}
		if i%6 == 0 {
			if err := s.Compact(); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	before := map[string]int64{}
	segs, _ := filepath.Glob(filepath.Join(dir, "log", "*.zst"))
	for _, p := range segs {
		st, _ := os.Stat(p)
		before[p] = st.Size()
	}
	if err := s.DeleteSite("doomed"); err != nil {
		t.Fatal(err)
	}
	if err := s.GCLog(); err != nil {
		t.Fatal(err)
	}
	segs, _ = filepath.Glob(filepath.Join(dir, "log", "*.zst"))
	rewritten := 0
	var buf []byte
	for _, p := range segs {
		if st, _ := os.Stat(p); st.Size() != before[p] {
			rewritten++
		}
		ok, err := scrubTrailer(OSFS, p, &buf)
		if err != nil || !ok {
			t.Fatalf("%s after log GC: trailer ok=%v err=%v", filepath.Base(p), ok, err)
		}
	}
	if rewritten == 0 {
		t.Fatal("log GC rewrote no compressed segment: the test does not reach it")
	}
}

// Hourly buckets on a UTC day with a DST change: the offset changes inside the day. The 5-seed
// differential in the mutation matrix did not happen to draw such a query.
func TestHourBucketsAcrossDST(t *testing.T) {
	cases := []struct {
		tz  string
		day string
	}{
		{"Europe/Berlin", "2025-03-30"},
		{"America/New_York", "2025-03-09"},
		{"America/New_York", "2025-11-02"},
		{"Australia/Lord_Howe", "2025-04-05"},
	}
	for _, tc := range cases {
		loc, err := time.LoadLocation(tc.tz)
		if err != nil {
			t.Fatal(err)
		}
		d0, _ := time.Parse("2006-01-02", tc.day)
		from := d0.UnixMicro() - dayUS
		s := openT(t, t.TempDir(), Options{})
		var evs []Event
		want := map[int64]int64{}
		for ts := from; ts < from+3*dayUS; ts += 20 * 60_000_000 {
			evs = append(evs, ev("a", ts, byte(ts/dayUS), "/"))
			lt := time.UnixMicro(ts).In(loc)
			want[time.Date(lt.Year(), lt.Month(), lt.Day(), lt.Hour(), 0, 0, 0, time.UTC).UnixMicro()]++
		}
		if err := s.Append(evs); err != nil {
			t.Fatal(err)
		}
		for round := 0; round < 2; round++ {
			rows, err := s.Query(Query{Site: "a", From: from, To: from + 3*dayUS, TZ: tc.tz, GroupBy: "time:hour", Metrics: MPageviews})
			if err != nil {
				t.Fatal(err)
			}
			got := map[int64]int64{}
			for _, r := range rows {
				got[r.Bucket] = r.Pageviews
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s %s round %d: %d buckets, want %d", tc.tz, tc.day, round, len(got), len(want))
			}
			if err := s.Compact(); err != nil {
				t.Fatal(err)
			}
		}
		s.Close()
	}
}
