package store

import (
	"encoding/binary"
	"fmt"
	"math/rand/v2"
	"testing"

	"github.com/klauspost/compress/zstd"
)

// The kernels the profile points at, measured alone, on 64k codes with a realistic distribution.
func benchCodes(w int) []uint32 {
	r := rand.New(rand.NewPCG(1, uint64(w)))
	out := make([]uint32, 1<<16)
	for i := range out {
		out[i] = uint32(r.Int64N(int64(1) << w))
	}
	return out
}

func BenchmarkUnpack(b *testing.B) {
	for _, w := range []int{1, 3, 6, 8, 11, 16, 30} {
		vals := benchCodes(w)
		p := appendPacked(nil, vals, 0, w)
		out := make([]uint32, len(vals))
		b.Run(fmt.Sprintf("w%d", w), func(b *testing.B) {
			b.SetBytes(int64(len(vals)))
			for i := 0; i < b.N; i++ {
				unpack32(out, p, w, 0)
			}
		})
	}
}

func BenchmarkZstdFixedDecode(b *testing.B) {
	for _, w := range []int{1, 6, 11} {
		vals := benchCodes(w)
		raw := make([]byte, 0, 2*len(vals))
		for _, v := range vals {
			raw = binary.LittleEndian.AppendUint16(raw, uint16(v))
		}
		enc := newEncoder()
		comp := enc.EncodeAll(raw, nil)
		d := zstdDecPool.Get().(*zstd.Decoder)
		out := make([]uint32, len(vals))
		buf := make([]byte, 0, len(raw))
		b.Run(fmt.Sprintf("w%d", w), func(b *testing.B) {
			b.SetBytes(int64(len(vals)))
			for i := 0; i < b.N; i++ {
				x, _ := d.DecodeAll(comp, buf[:0])
				for k := range out {
					out[k] = uint32(binary.LittleEndian.Uint16(x[2*k:]))
				}
			}
		})
	}
}

func BenchmarkFilterAllowed(b *testing.B) {
	vals := benchCodes(8)
	allowed := make([]bool, 256)
	allowed[7] = true
	b.Run("branchy", func(b *testing.B) {
		b.SetBytes(int64(len(vals)))
		for i := 0; i < b.N; i++ {
			n := 0
			for _, v := range vals {
				if allowed[v] {
					n++
				}
			}
			_ = n
		}
	})
}
