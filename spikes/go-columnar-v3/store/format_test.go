package store

import (
	"bytes"
	"flag"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

var update = flag.Bool("update", false, "rewrite golden files")

func goldenEvents() []Event {
	r := rand.New(rand.NewPCG(77, 1))
	evs := tinyEvents(r, 300, "golden", day2025)
	for i := range evs {
		if i%3 == 0 {
			evs[i].Stable[0] = 1 + byte(i%5)
		}
		if evs[i].Type == TypeCustom {
			evs[i].Strs[DimProps] = `{"plan":"pro"}`
		}
	}
	return evs
}

func copyDir(t *testing.T, from, to string) {
	t.Helper()
	os.MkdirAll(to, 0o755)
	es, err := os.ReadDir(from)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range es {
		b, err := os.ReadFile(filepath.Join(from, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(to, e.Name()), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func eventsOf(t *testing.T, s *Store) []Event {
	t.Helper()
	var out []Event
	if err := s.Scan("", func(e Event) error { out = append(out, e); return nil }); err != nil {
		t.Fatal(err)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.TS != b.TS {
			return a.TS < b.TS
		}
		if a.User != b.User {
			return compareUUID(a.User, b.User) < 0
		}
		return a.Strs[DimPath] < b.Strs[DimPath]
	})
	return out
}

// TestLogGolden pins the on-disk log format. A log written by version 1 must read back forever.
// A change that breaks this breaks self-hosted users' data: do not -update it casually.
func TestLogGolden(t *testing.T) {
	dir := filepath.Join("testdata", "log-v1")
	if *update {
		os.RemoveAll(dir)
		tmp := t.TempDir()
		s := openT(t, tmp, Options{NoCompressLog: true, SegmentBytes: 16 << 10})
		evs := goldenEvents()
		if err := s.Append(evs[:100]); err != nil {
			t.Fatal(err)
		}
		if err := s.DropBefore("golden", DayOf(day2025)-10); err != nil {
			t.Fatal(err)
		}
		if err := s.Append(evs[100:]); err != nil {
			t.Fatal(err)
		}
		s.Close()
		copyDir(t, filepath.Join(tmp, "log"), dir)
	}
	tmp := t.TempDir()
	copyDir(t, dir, filepath.Join(tmp, "log"))
	s := openT(t, tmp, Options{NoCompressLog: true})
	defer s.Close()
	want := goldenEvents()
	sort.Slice(want, func(i, j int) bool {
		a, b := want[i], want[j]
		if a.TS != b.TS {
			return a.TS < b.TS
		}
		if a.User != b.User {
			return compareUUID(a.User, b.User) < 0
		}
		return a.Strs[DimPath] < b.Strs[DimPath]
	})
	got := eventsOf(t, s)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("golden log reads differently (%d vs %d events)", len(got), len(want))
	}
}

// TestPartV3Golden: same events give the same v3 bytes, on every codec, and each codec reads back to
// the same columns across block boundaries.
func TestPartV3Golden(t *testing.T) {
	v := newMerged(DayOf(day2025), nil, buildMem("golden", goldenEvents(), DayOf(day2025)).snap())
	b3, err := encodePart("golden", v, 3)
	if err != nil {
		t.Fatal(err)
	}
	g3 := filepath.Join("testdata", "part-v3.col")
	if *update {
		os.WriteFile(g3, b3, 0o644)
	}
	want, err := os.ReadFile(g3)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b3, want) {
		t.Errorf("v3 encoding changed; a part on disk would no longer equal a rebuild")
	}
	oldB, oldC := BlockRows, DefaultCodec
	defer func() { BlockRows, DefaultCodec = oldB, oldC }()
	for _, br := range []int{1, 2, 3, 1 << 16} {
		for _, c := range []Codec{CodecFixedZstd, CodecPacked, CodecPackedZstd} {
			BlockRows, DefaultCodec = br, c
			fs := newCrashFS(1)
			fs.MkdirAll("/p")
			b, err := encodePart("golden", v, 3)
			if err != nil {
				t.Fatal(err)
			}
			f, _ := fs.Create("/p/x.col")
			f.Write(b)
			p, err := openPart(fs, "/p/x.col", 1, newColCache(1<<20))
			if err != nil {
				t.Fatal(err)
			}
			if br == 1 && len(p.v3.blocks) < 2 {
				t.Fatalf("expected several blocks, got %d", len(p.v3.blocks))
			}
			ts1, _ := p.TS()
			ts2, _ := v.TS()
			if !reflect.DeepEqual(ts1, ts2) {
				t.Fatalf("block %d codec %d: ts differ", br, c)
			}
			f1, err := p.Frags()
			if err != nil {
				t.Fatal(err)
			}
			f2, _ := v.Frags()
			if !reflect.DeepEqual(f1, f2) {
				t.Fatalf("block %d codec %d: fragments differ", br, c)
			}
			for i := 0; i < NumDims; i++ {
				c1, d1, err := p.Dim(i)
				if err != nil {
					t.Fatal(err)
				}
				c2, d2, _ := v.Dim(i)
				if !reflect.DeepEqual(c1, c2) || !reflect.DeepEqual(d1, d2) {
					t.Fatalf("block %d codec %d: dim %d differs", br, c, i)
				}
			}
			s1, sd1, err := p.Stable()
			if err != nil {
				t.Fatal(err)
			}
			s2, sd2, _ := v.Stable()
			if !reflect.DeepEqual(s1, s2) || !reflect.DeepEqual(sd1, sd2) {
				t.Fatalf("block %d codec %d: stable differs", br, c)
			}
			e1, err := p.Edges()
			if err != nil {
				t.Fatal(err)
			}
			e2, _ := v.Edges()
			if !reflect.DeepEqual(e1, e2) {
				t.Fatalf("block %d codec %d: edges differ", br, c)
			}
		}
	}
}

// TestPartFormats: v2 golden bytes are stable (rebuild determinism across commits); v1 parts, which
// have no stable-id sections, stay readable; and Open upgrades them from the log by default.
func TestPartFormats(t *testing.T) {
	v := newMerged(DayOf(day2025), nil, buildMem("golden", goldenEvents(), DayOf(day2025)).snap())
	b2, err := encodePart("golden", v, 2)
	if err != nil {
		t.Fatal(err)
	}
	b1, err := encodePart("golden", v, 1)
	if err != nil {
		t.Fatal(err)
	}
	g2 := filepath.Join("testdata", "part-v2.col")
	g1 := filepath.Join("testdata", "part-v1.col")
	if *update {
		os.WriteFile(g2, b2, 0o644)
		os.WriteFile(g1, b1, 0o644)
	}
	want2, err := os.ReadFile(g2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b2, want2) {
		t.Errorf("encoding changed: same events no longer give the same bytes; every part on users' disks would look different from a rebuild")
	}
	// read the committed v1 file through the current reader
	fs := newCrashFS(1)
	fs.MkdirAll("/p")
	raw, err := os.ReadFile(g1)
	if err != nil {
		t.Fatal(err)
	}
	f, _ := fs.Create("/p/v1.col")
	f.Write(raw)
	p, err := openPart(fs, "/p/v1.col", 1, newColCache(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	if p.version != 1 {
		t.Fatalf("version %d", p.version)
	}
	sc, sd, err := p.Stable()
	if err != nil {
		t.Fatal(err)
	}
	if len(sd) != 1 || len(sc) != p.rows {
		t.Fatalf("v1 stable: %d dict, %d codes", len(sd), len(sc))
	}
	ts1, _ := p.TS()
	ts2, _ := v.TS()
	if !reflect.DeepEqual(ts1, ts2) {
		t.Fatal("v1 ts differ")
	}
}

func buildMem(site string, evs []Event, day int64) *memDay {
	m := newMemDay(site, day)
	for i := range evs {
		if DayOf(evs[i].TS) == day {
			m.add(uint64(i+1), &evs[i])
		}
	}
	return m
}

// TestOldPartsAreUpgraded writes a store with v1 parts by rewriting them, then opens it: with
// NoUpgrade queries still work on the old files, by default they are rebuilt and match the log.
func TestOldPartsAreUpgraded(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{})
	evs := goldenEvents()
	if err := s.Append(evs); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	q := Query{Site: "golden", From: day2025, To: day2025 + 4*dayUS, GroupBy: "path"}
	want, err := s.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	wantEvents := eventsOf(t, s)
	s.mu.RLock()
	var ps []*part
	for _, days := range s.snap.parts {
		for _, p := range days {
			ps = append(ps, p)
		}
	}
	s.mu.RUnlock()
	for _, p := range ps {
		b, err := encodePart(p.site, p, 1)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p.path, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	old := openT(t, dir, Options{NoUpgrade: true})
	got, err := old.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("v1 parts answer differently")
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	up := openT(t, dir, Options{})
	defer up.Close()
	got, err = up.Query(q)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("upgraded parts answer differently")
	}
	if !reflect.DeepEqual(eventsOf(t, up), wantEvents) {
		t.Fatal("upgrade lost stable ids or events")
	}
	assertDerivedEqualRebuild(t, up, dir)
	// a part version from the future is rebuilt too, not trusted
	up.Close()
	m, _ := filepath.Glob(filepath.Join(dir, "parts", "*", "*.col"))
	b, _ := os.ReadFile(m[0])
	b[8] = 99
	os.WriteFile(m[0], b, 0o644)
	fut := openT(t, dir, Options{})
	defer fut.Close()
	got, err = fut.Query(q)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("after a future-version file: %v", err)
	}
}
