package store

import (
	"os"
	"testing"

	"github.com/RoaringBitmap/roaring/v2"
)

// BenchmarkFilter answers "do we want bitmaps?": the filtered query over a 30-day
// range, by scanning codes versus by ANDing per-partition roaring bitmaps.
// Run: STORE_DIR=<naive data dir> go test ./store -bench Filter -run ^$
func BenchmarkFilter(b *testing.B) {
	dir := os.Getenv("STORE_DIR")
	if dir == "" {
		b.Skip("STORE_DIR not set")
	}
	s, err := Open(dir)
	if err != nil {
		b.Fatal(err)
	}
	const site = "site-a"
	const country, path = "DE", "/section-3"
	from, to := int64(0), int64(1<<62)
	cCode, pCode := s.dicts["country"].codes[country], s.dicts["path"].codes[path]
	ci, pi := events.idx["country"], events.idx["pathname"]

	type bitmaps struct{ country, path map[uint32]*roaring.Bitmap }
	var idx []bitmaps
	var bytes uint64
	rows := 0
	for _, sc := range s.scans(events, site, from, to) {
		bm := bitmaps{map[uint32]*roaring.Bitmap{}, map[uint32]*roaring.Bitmap{}}
		add := func(m map[uint32]*roaring.Bitmap, code uint32, i int) {
			if m[code] == nil {
				m[code] = roaring.New()
			}
			m[code].Add(uint32(i))
		}
		for i, c := range sc.p.col(ci).u16 {
			add(bm.country, uint32(c), i)
		}
		for i, c := range sc.p.col(pi).u32 {
			add(bm.path, c, i)
		}
		for _, m := range []map[uint32]*roaring.Bitmap{bm.country, bm.path} {
			for _, x := range m {
				x.RunOptimize()
				bytes += x.GetSerializedSizeInBytes()
			}
		}
		rows += sc.p.n
		idx = append(idx, bm)
	}
	b.Logf("%d rows; roaring index on two columns: %.1f MiB serialized", rows, float64(bytes)/(1<<20))

	var want uint64
	b.Run("scan", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			var n uint64
			for _, sc := range s.scans(events, site, from, to) {
				cs, ps := sc.p.col(ci).u16, sc.p.col(pi).u32
				for j := sc.lo; j < sc.hi; j++ {
					if uint32(cs[j]) == cCode && ps[j] == pCode {
						n++
					}
				}
			}
			want = n
		}
	})
	b.Run("roaring", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			var n uint64
			for _, bm := range idx {
				if x, y := bm.country[cCode], bm.path[pCode]; x != nil && y != nil {
					n += x.AndCardinality(y)
				}
			}
			if n != want {
				b.Fatalf("roaring %d, scan %d", n, want)
			}
		}
	})
}
