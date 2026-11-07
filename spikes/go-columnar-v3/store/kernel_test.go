package store

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
)

func packedTestData(n, w int) ([]uint32, []byte) {
	r := rand.New(rand.NewPCG(uint64(w), 7))
	vals := make([]uint32, n)
	for i := range vals {
		if w == 32 {
			vals[i] = r.Uint32()
		} else {
			vals[i] = r.Uint32() & (1<<w - 1)
		}
	}
	return vals, appendPacked(nil, vals, 0, w)
}

// Every width, every length around the fast loops' limits, with and without a base: the kernels
// (pure Go, and SIMD when built in) must agree with a value-at-a-time read.
func TestUnpackKernels(t *testing.T) {
	for w := 1; w <= 32; w++ {
		for _, n := range []int{1, 2, 7, 8, 9, 15, 16, 17, 63, 64, 65, 1000} {
			vals, p := packedTestData(n, w)
			got := make([]uint32, n)
			for _, base := range []uint32{0, 5} {
				want := slices.Clone(vals)
				for i := range want {
					want[i] += base
				}
				unpack32(got, p, w, base)
				if !slices.Equal(got, want) {
					t.Fatalf("unpack32 w=%d n=%d base=%d", w, n, base)
				}
				clear(got)
				unpack32Go(got, p, w, base, 0)
				if !slices.Equal(got, want) {
					t.Fatalf("unpack32Go w=%d n=%d base=%d", w, n, base)
				}
				rows := make([]uint32, 0, n)
				for r := 0; r < n; r += 3 {
					rows = append(rows, uint32(r))
				}
				clear(got)
				src := append([]byte{encBits}, appendUvarintForTest(uint64(base))...)
				src = append(src, byte(w))
				src = append(src, p...)
				if _, err := decodeU32sAt(src, got, rows); err != nil {
					t.Fatal(err)
				}
				for _, r := range rows {
					if got[r] != want[r] {
						t.Fatalf("decodeU32sAt w=%d n=%d row %d", w, n, r)
					}
				}
			}
		}
	}
}

func BenchmarkUnpack(b *testing.B) {
	for _, w := range []int{1, 3, 6, 8, 11, 16, 25, 30} {
		vals, p := packedTestData(1<<16, w)
		out := make([]uint32, len(vals))
		b.Run(fmt.Sprintf("kernel/w%d", w), func(b *testing.B) {
			b.SetBytes(int64(len(vals) * 4))
			for b.Loop() {
				unpack32(out, p, w, 0)
			}
		})
		b.Run(fmt.Sprintf("go/w%d", w), func(b *testing.B) {
			b.SetBytes(int64(len(vals) * 4))
			for b.Loop() {
				unpack32Go(out, p, w, 0, 0)
			}
		})
	}
}

func BenchmarkZstdFixedDecode(b *testing.B) {
	enc := newEncoder()
	defer encoderPool.Put(enc)
	for _, w := range []int{1, 6, 11} {
		vals, _ := packedTestData(1<<16, w)
		raw := encodeU32s(nil, vals, CodecFixedZstd)
		c := enc.EncodeAll(raw, nil)
		d := zstdDecPool.Get().(interface {
			DecodeAll([]byte, []byte) ([]byte, error)
		})
		out := make([]uint32, len(vals))
		var tmp []byte
		b.Run(fmt.Sprintf("w%d", w), func(b *testing.B) {
			b.SetBytes(int64(len(vals) * 4))
			for b.Loop() {
				var err error
				if tmp, err = d.DecodeAll(c, tmp[:0]); err != nil {
					b.Fatal(err)
				}
				if err := decodeU32s(tmp, out); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkFilter(b *testing.B) {
	codes, _ := packedTestData(1<<16, 8)
	for _, pct := range []int{1, 20, 50} {
		table := make([]uint8, 256)
		allowed := make([]bool, 256)
		for i := range table {
			if i*100 < pct*256 {
				table[i], allowed[i] = 1, true
			}
		}
		sel := make([]uint32, len(codes))
		b.Run(fmt.Sprintf("branchless/%dpct", pct), func(b *testing.B) {
			b.SetBytes(int64(len(codes) * 4))
			for b.Loop() {
				selectRows(sel, codes, table)
			}
		})
		b.Run(fmt.Sprintf("branchy/%dpct", pct), func(b *testing.B) {
			b.SetBytes(int64(len(codes) * 4))
			for b.Loop() {
				n := 0
				for r, c := range codes {
					if allowed[c] {
						sel[n] = uint32(r)
						n++
					}
				}
			}
		})
	}
}

func appendUvarintForTest(v uint64) []byte {
	var out []byte
	for v >= 0x80 {
		out = append(out, byte(v)|0x80)
		v >>= 7
	}
	return append(out, byte(v))
}
