//go:build goexperiment.simd

package store

import "simd/archsimd"

// One experiment, behind GOEXPERIMENT=simd: bit-unpacking with AVX2. Every group of 8 values starts
// on a byte, so byte shuffle and bit shifts are constants per width. No CPU floor: without AVX2, or
// in a normal build, the pure Go loop in enc.go runs.

type unpackTable struct {
	shuf   archsimd.Int8x32
	shifts archsimd.Uint32x8
	mask   archsimd.Uint32x8
}

var unpackTables [26]unpackTable

func init() {
	if !archsimd.X86.AVX2() {
		return
	}
	for w := 1; w <= 25; w++ {
		var idx [32]int8
		var sh, mk [8]uint32
		for j := 0; j < 8; j++ {
			lane := j / 4
			bit := j * w
			from := 0
			if lane == 1 {
				from = (4 * w) / 8
			}
			b := bit/8 - from
			sh[j] = uint32(bit % 8)
			mk[j] = uint32(1)<<w - 1
			for k := 0; k < 4; k++ {
				idx[j*4+k] = int8(b + k)
			}
		}
		unpackTables[w] = unpackTable{archsimd.LoadInt8x32Array(&idx), archsimd.LoadUint32x8Array(&sh), archsimd.LoadUint32x8Array(&mk)}
	}
	simdUnpack = unpackAVX2
}

func unpackAVX2(out []uint32, p []byte, w int, base uint32) int {
	t := &unpackTables[w]
	var b8 [8]uint32
	for i := range b8 {
		b8[i] = base
	}
	bv := archsimd.LoadUint32x8Array(&b8)
	i, off := 0, 0
	hi := w / 2
	for i+8 <= len(out) && off+hi+16 <= len(p) {
		lo16 := archsimd.LoadUint8x16(p[off:])
		hi16 := archsimd.LoadUint8x16(p[off+hi:])
		v := archsimd.Uint8x32{}.SetLo(lo16).SetHi(hi16)
		x := v.PermuteOrZeroGrouped(t.shuf).AsUint32x8().ShiftRight(t.shifts).And(t.mask).Add(bv)
		x.Store(out[i:])
		i += 8
		off += w
	}
	return i
}
