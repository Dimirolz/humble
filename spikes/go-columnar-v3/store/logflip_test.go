package store

import (
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func logFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	names, err := filepath.Glob(filepath.Join(dir, "log", "*"))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, n := range names {
		b, err := os.ReadFile(n)
		if err != nil {
			t.Fatal(err)
		}
		out[filepath.Base(n)] = string(b)
	}
	return out
}

func sameLog(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

func flipAt(t *testing.T, path string, off int) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b[off] ^= 0x10
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func activeSegment(t *testing.T, dir string) string {
	t.Helper()
	segs, _ := filepath.Glob(filepath.Join(dir, "log", "*.seg"))
	if len(segs) == 0 {
		t.Fatal("no active segment")
	}
	slices.Sort(segs)
	return segs[len(segs)-1]
}

func countRows(t *testing.T, s *Store) int64 {
	t.Helper()
	rows, err := s.Query(Query{Site: "a", From: day2025 - dayUS, To: day2025 + 2*dayUS, Metrics: MAll})
	if err != nil {
		t.Fatal(err)
	}
	return rows[0].Pageviews + rows[0].Events
}

// A bit flip in the middle of the active segment, in events that are not in any part yet, is not a
// torn tail: later batches prove the data was acknowledged. Open refuses, and changes nothing.
func TestBitFlipActiveSegmentUncompacted(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{NoCompressLog: true, SegmentBytes: 1 << 30})
	r := rand.New(rand.NewPCG(5, 8))
	for i := 0; i < 10; i++ {
		if err := s.Append(tinyEvents(r, 50, "a", day2025)); err != nil {
			t.Fatal(err)
		}
	}
	want := countRows(t, s)
	s.Close()
	seg := activeSegment(t, dir)
	st, _ := os.Stat(seg)
	clean := logFiles(t, dir)
	saved, _ := os.ReadFile(seg)
	flipAt(t, seg, int(st.Size())/3)
	before := logFiles(t, dir)
	if _, err := Open(dir, Options{NoCompressLog: true}); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("flip in acknowledged events: Open returned %v", err)
	}
	if !sameLog(before, logFiles(t, dir)) {
		t.Fatal("refusing Open changed the log")
	}
	// Undo the flip: nothing was lost.
	if err := os.WriteFile(seg, saved, 0o644); err != nil {
		t.Fatal(err)
	}
	if !sameLog(clean, logFiles(t, dir)) {
		t.Fatal("restore failed")
	}
	s = openT(t, dir, Options{NoCompressLog: true})
	defer s.Close()
	if got := countRows(t, s); got != want {
		t.Fatalf("after restoring: %d events, want %d", got, want)
	}
}

// The final batch before a clean shutdown is protected by the mark Close writes.
func TestBitFlipFinalBatchAfterCleanClose(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{NoCompressLog: true, SegmentBytes: 1 << 30})
	r := rand.New(rand.NewPCG(5, 9))
	if err := s.Append(tinyEvents(r, 50, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	seg := activeSegment(t, dir)
	st, _ := os.Stat(seg)
	flipAt(t, seg, int(st.Size())-200)
	before := logFiles(t, dir)
	if _, err := Open(dir, Options{NoCompressLog: true}); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("flip in the final batch: Open returned %v", err)
	}
	if !sameLog(before, logFiles(t, dir)) {
		t.Fatal("refusing Open changed the log")
	}
}

// A flip in events already in parts: Open refuses, and must decide before touching the log.
func TestBitFlipActiveSegmentCompacted(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{NoCompressLog: true, SegmentBytes: 1 << 30})
	r := rand.New(rand.NewPCG(5, 10))
	// One batch, so that no mark proves anything: only the watermark tells.
	if err := s.Append(tinyEvents(r, 200, "a", day2025)); err != nil {
		t.Fatal(err)
	}
	if err := s.Compact(); err != nil {
		t.Fatal(err)
	}
	s.Close()
	seg := activeSegment(t, dir)
	// Cut the mark Close wrote, which would be proof by itself: only the watermark tells now.
	b, _ := os.ReadFile(seg)
	body := b[segHeaderSize:]
	lastFrame := 0
	for off := 0; off < len(body); {
		lastFrame = off
		off += 8 + int(binary.LittleEndian.Uint32(body[off:]))
	}
	if body[lastFrame+8] != kindMark {
		t.Fatal("expected the log to end in a mark")
	}
	if err := os.Truncate(seg, int64(segHeaderSize+lastFrame)); err != nil {
		t.Fatal(err)
	}
	flipAt(t, seg, segHeaderSize+lastFrame/2)
	before := logFiles(t, dir)
	if _, err := Open(dir, Options{NoCompressLog: true}); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("flip below the watermark: Open returned %v", err)
	}
	if !sameLog(before, logFiles(t, dir)) {
		t.Fatal("refusing Open changed the log")
	}
	for name := range before {
		if strings.Contains(name, ".torn") {
			t.Fatalf("unexpected %s", name)
		}
	}
}

// A real torn tail still opens: it is cut, kept aside, and counted.
func TestTornTailStillRecovers(t *testing.T) {
	dir := t.TempDir()
	s := openT(t, dir, Options{NoCompressLog: true, SegmentBytes: 1 << 30})
	r := rand.New(rand.NewPCG(5, 11))
	for i := 0; i < 3; i++ {
		if err := s.Append(tinyEvents(r, 50, "a", day2025)); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	seg := activeSegment(t, dir)
	st, _ := os.Stat(seg)
	if err := os.Truncate(seg, st.Size()-30); err != nil { // cuts Close's mark and a bit of the batch
		t.Fatal(err)
	}
	s = openT(t, dir, Options{NoCompressLog: true})
	defer s.Close()
	if s.Stats().TornBytes == 0 {
		t.Fatal("nothing was cut")
	}
	if torn, _ := filepath.Glob(seg + ".torn-*"); len(torn) != 1 {
		t.Fatalf("torn files: %v", torn)
	}
}

// Sealed compressed segments covered by parts are skipped at startup. The scrub finds damage in them
// by checksum alone, and Open and queries keep working.
func TestScrubFindsFlipInSealedSegment(t *testing.T) {
	build := func(t *testing.T) (string, string) {
		dir := t.TempDir()
		s := openT(t, dir, Options{SegmentBytes: 1 << 10})
		r := rand.New(rand.NewPCG(5, 12))
		for i := 0; i < 10; i++ {
			if err := s.Append(tinyEvents(r, 50, "a", day2025)); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.Compact(); err != nil {
			t.Fatal(err)
		}
		if err := s.ScrubLog(); err != nil {
			t.Fatalf("clean log: %v", err)
		}
		s.Close()
		segs, _ := filepath.Glob(filepath.Join(dir, "log", "*.zst"))
		if len(segs) < 2 {
			t.Fatalf("want compressed segments, have %v", segs)
		}
		slices.Sort(segs)
		return dir, segs[0]
	}
	t.Run("trailer", func(t *testing.T) {
		dir, seg := build(t)
		st, _ := os.Stat(seg)
		flipAt(t, seg, int(st.Size())/2)
		s := openT(t, dir, Options{ScrubOnOpen: true})
		s.scrubWG.Wait()
		if err := s.LogHealth(); !errors.Is(err, ErrCorrupt) {
			t.Fatalf("LogHealth after Open: %v", err)
		}
		if countRows(t, s) == 0 {
			t.Fatal("queries must keep working")
		}
		if err := s.ScrubLog(); !errors.Is(err, ErrCorrupt) {
			t.Fatalf("ScrubLog: %v", err)
		}
		s.Close()
	})
	t.Run("flip in trailer", func(t *testing.T) {
		dir, seg := build(t)
		st, _ := os.Stat(seg)
		flipAt(t, seg, int(st.Size())-2) // the stored checksum
		s := openT(t, dir, Options{})
		defer s.Close()
		if err := s.ScrubLog(); !errors.Is(err, ErrCorrupt) {
			t.Fatalf("ScrubLog: %v", err)
		}
	})
	t.Run("no trailer, as written by v2", func(t *testing.T) {
		dir, seg := build(t)
		b, _ := os.ReadFile(seg)
		if err := os.WriteFile(seg, b[:len(b)-segTrailerSize], 0o644); err != nil {
			t.Fatal(err)
		}
		s := openT(t, dir, Options{})
		if err := s.ScrubLog(); err != nil {
			t.Fatalf("intact old segment: %v", err)
		}
		s.Close()
		flipAt(t, seg, (len(b)-segTrailerSize)/2)
		s = openT(t, dir, Options{})
		defer s.Close()
		if err := s.ScrubLog(); !errors.Is(err, ErrCorrupt) {
			t.Fatalf("ScrubLog: %v", err)
		}
	})
}
