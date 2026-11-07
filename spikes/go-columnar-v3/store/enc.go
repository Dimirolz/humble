package store

import (
	"encoding/binary"
	"errors"
	"math/bits"
)

// Integer column encodings of format v3. An encoded column is self-describing (first byte), so a
// reader never depends on which encoder mode wrote it:
//
//	encConst  value as uvarint: every row holds it (an all-empty dimension costs two bytes)
//	encFixed  width byte (2 or 4), little-endian fixed-width values; meant for zstd on top
//	encBits   uvarint base, width byte, LSB-first bit-packed (value-base)
//	encRLE    uvarint run count, uvarint base, width byte for values, width byte for run lengths,
//	          packed values, packed lengths
//
// All decoders are total: arbitrary bytes give an error or values, never a panic.
const (
	encConst = byte(iota)
	encFixed
	encBits
	encRLE
)

// Codec selects how columns are written. It changes bytes on disk, not query results.
type Codec uint8

const (
	// CodecFixedZstd: fixed-width codes, zstd on every section (v2's scheme, per block).
	CodecFixedZstd Codec = iota
	// CodecPacked: bit-packed or RLE, no zstd on integer columns.
	CodecPacked
	// CodecPackedZstd: bit-packed or RLE, zstd on top where it saves at least 1/8.
	CodecPackedZstd
)

var errEnc = errors.New("bad column encoding")

func bitWidth32(x uint32) int { return bits.Len32(x) }
func bitWidth64(x uint64) int { return bits.Len64(x) }

func packedLen(n, w int) int { return (n*w + 7) / 8 }

// appendPacked appends LSB-first w-bit values.
func appendPacked(b []byte, vals []uint32, base uint32, w int) []byte {
	if w == 0 {
		return b
	}
	var acc uint64
	nb := 0
	for _, v := range vals {
		acc |= uint64(v-base) << nb
		nb += w
		for nb >= 8 {
			b = append(b, byte(acc))
			acc >>= 8
			nb -= 8
		}
	}
	if nb > 0 {
		b = append(b, byte(acc))
	}
	return b
}

func appendPacked64(b []byte, vals []uint64, w int) []byte {
	if w == 0 {
		return b
	}
	var acc uint64
	nb := 0
	for _, v := range vals {
		for rem, sh := w, 0; rem > 0; {
			take := min(rem, 64-nb)
			if nb == 64 {
				take = 0
			}
			acc |= (v >> sh) << nb
			if take == 64 {
				nb = 64
			} else {
				acc &= uint64(1)<<(nb+take) - 1
				nb += take
			}
			rem -= take
			sh += take
			for nb >= 8 {
				b = append(b, byte(acc))
				acc >>= 8
				nb -= 8
			}
		}
	}
	if nb > 0 {
		b = append(b, byte(acc))
	}
	return b
}

// encodeU32s encodes one column. dictLen > 0 means values are codes of a dictionary of that size.
func encodeU32s(b []byte, vals []uint32, c Codec) []byte {
	if len(vals) == 0 {
		b = append(b, encConst)
		return binary.AppendUvarint(b, 0)
	}
	lo, hi := vals[0], vals[0]
	runs := 1
	var maxRun, cur uint32 = 1, 1
	for i := 1; i < len(vals); i++ {
		v := vals[i]
		lo, hi = min(lo, v), max(hi, v)
		if v != vals[i-1] {
			runs++
			cur = 0
		}
		cur++
		maxRun = max(maxRun, cur)
	}
	if lo == hi {
		b = append(b, encConst)
		return binary.AppendUvarint(b, uint64(lo))
	}
	if c == CodecFixedZstd {
		b = append(b, encFixed)
		if hi < 1<<16 {
			b = append(b, 2)
			for _, v := range vals {
				b = binary.LittleEndian.AppendUint16(b, uint16(v))
			}
			return b
		}
		b = append(b, 4)
		for _, v := range vals {
			b = binary.LittleEndian.AppendUint32(b, v)
		}
		return b
	}
	w := bitWidth32(hi - lo)
	wr := bitWidth32(maxRun)
	plain := packedLen(len(vals), w)
	rle := packedLen(runs, w) + packedLen(runs, wr)
	// RLE decodes slower than plain unpacking, so it must save a lot.
	if rle*2 < plain {
		return appendRLE(b, vals, lo, w, wr, runs)
	}
	b = append(b, encBits)
	b = binary.AppendUvarint(b, uint64(lo))
	b = append(b, byte(w))
	return appendPacked(b, vals, lo, w)
}

func appendRLE(b []byte, vals []uint32, lo uint32, w, wr, runs int) []byte {
	b = append(b, encRLE)
	b = binary.AppendUvarint(b, uint64(runs))
	b = binary.AppendUvarint(b, uint64(lo))
	b = append(b, byte(w), byte(wr))
	rv := make([]uint32, 0, runs)
	rl := make([]uint32, 0, runs)
	for i := 0; i < len(vals); {
		j := i + 1
		for j < len(vals) && vals[j] == vals[i] {
			j++
		}
		rv = append(rv, vals[i])
		rl = append(rl, uint32(j-i))
		i = j
	}
	b = appendPacked(b, rv, lo, w)
	return appendPacked(b, rl, 0, wr)
}

// decodeU32s fills out from an encoded column. The input may be any bytes.
func decodeU32s(src []byte, out []uint32) error {
	if len(src) < 1 {
		return errEnc
	}
	switch src[0] {
	case encConst:
		v, k := binary.Uvarint(src[1:])
		if k <= 0 || v > 1<<32-1 || 1+k != len(src) {
			return errEnc
		}
		x := uint32(v)
		if x == 0 {
			clear(out)
			return nil
		}
		for i := range out {
			out[i] = x
		}
		return nil
	case encFixed:
		if len(src) < 2 {
			return errEnc
		}
		w := int(src[1])
		p := src[2:]
		if (w != 2 && w != 4) || len(p) != w*len(out) {
			return errEnc
		}
		if w == 2 {
			for i := range out {
				out[i] = uint32(binary.LittleEndian.Uint16(p[2*i:]))
			}
		} else {
			for i := range out {
				out[i] = binary.LittleEndian.Uint32(p[4*i:])
			}
		}
		return nil
	case encBits:
		base, k := binary.Uvarint(src[1:])
		if k <= 0 || base > 1<<32-1 || 1+k >= len(src) {
			return errEnc
		}
		w := int(src[1+k])
		p := src[2+k:]
		if w > 32 || len(p) != packedLen(len(out), w) {
			return errEnc
		}
		unpack32(out, p, w, uint32(base))
		return nil
	case encRLE:
		return decodeRLE(src[1:], out)
	}
	return errEnc
}

// decodeU32sAt is decodeU32s when only the listed rows (ascending) will be read: packed columns are
// read at those positions alone, others in full. It returns the largest value among those rows.
func decodeU32sAt(src []byte, out, rows []uint32) (uint32, error) {
	if len(src) > 0 && src[0] == encBits {
		base, k := binary.Uvarint(src[1:])
		if k <= 0 || base > 1<<32-1 || 1+k >= len(src) {
			return 0, errEnc
		}
		w := int(src[1+k])
		p := src[2+k:]
		if w > 32 || len(p) != packedLen(len(out), w) {
			return 0, errEnc
		}
		mask := uint64(1)<<w - 1
		var m uint32
		for _, r := range rows {
			bit := int(r) * w
			off := bit >> 3
			var v uint64
			if off+8 <= len(p) {
				v = binary.LittleEndian.Uint64(p[off:])
			} else {
				for i := 0; off+i < len(p); i++ {
					v |= uint64(p[off+i]) << (8 * i)
				}
			}
			x := uint32((v>>(uint(bit)&7))&mask) + uint32(base)
			out[r] = x
			m = max(m, x)
		}
		return m, nil
	}
	if err := decodeU32s(src, out); err != nil {
		return 0, err
	}
	return maxU32(out), nil
}

func decodeRLE(src []byte, out []uint32) error {
	runs, k := binary.Uvarint(src)
	if k <= 0 || runs > uint64(len(out)) {
		return errEnc
	}
	src = src[k:]
	base, k := binary.Uvarint(src)
	if k <= 0 || base > 1<<32-1 || len(src) < k+2 {
		return errEnc
	}
	w, wr := int(src[k]), int(src[k+1])
	src = src[k+2:]
	if w > 32 || wr > 32 {
		return errEnc
	}
	nv, nl := packedLen(int(runs), w), packedLen(int(runs), wr)
	if len(src) != nv+nl {
		return errEnc
	}
	var vp, lp bitReader
	vp.b, lp.b = src[:nv], src[nv:]
	pos := 0
	for r := 0; r < int(runs); r++ {
		v := vp.read(w) + uint32(base)
		l := int(lp.read(wr))
		if l == 0 || l > len(out)-pos {
			return errEnc
		}
		for i := pos; i < pos+l; i++ {
			out[i] = v
		}
		pos += l
	}
	if pos != len(out) {
		return errEnc
	}
	return nil
}

type bitReader struct {
	b   []byte
	pos int
}

func (r *bitReader) read(w int) uint32 {
	var v uint64
	byteOff := r.pos >> 3
	for i := 0; i < 8 && byteOff+i < len(r.b); i++ {
		v |= uint64(r.b[byteOff+i]) << (8 * i)
	}
	v >>= uint(r.pos & 7)
	r.pos += w
	return uint32(v & (1<<w - 1))
}

// encodeU64s encodes non-negative 64-bit values (time offsets): constant or bit-packed.
func encodeU64s(b []byte, vals []uint64) []byte {
	if len(vals) == 0 {
		b = append(b, encConst)
		return binary.AppendUvarint(b, 0)
	}
	lo, hi := vals[0], vals[0]
	for _, v := range vals[1:] {
		lo, hi = min(lo, v), max(hi, v)
	}
	if lo == hi {
		b = append(b, encConst)
		return binary.AppendUvarint(b, lo)
	}
	b = append(b, encBits)
	b = binary.AppendUvarint(b, lo)
	w := bitWidth64(hi - lo)
	b = append(b, byte(w))
	tmp := make([]uint64, len(vals))
	for i, v := range vals {
		tmp[i] = v - lo
	}
	return appendPacked64(b, tmp, w)
}

func decodeU64s(src []byte, out []uint64) error {
	if len(src) < 1 {
		return errEnc
	}
	switch src[0] {
	case encConst:
		v, k := binary.Uvarint(src[1:])
		if k <= 0 || 1+k != len(src) {
			return errEnc
		}
		for i := range out {
			out[i] = v
		}
		return nil
	case encBits:
		base, k := binary.Uvarint(src[1:])
		if k <= 0 || 1+k >= len(src) {
			return errEnc
		}
		w := int(src[1+k])
		p := src[2+k:]
		if w > 56 || len(p) != packedLen(len(out), w) {
			return errEnc
		}
		unpack64(out, p, w, base)
		return nil
	}
	return errEnc
}

// unpack32 is the bit-unpacking kernel: LSB-first w-bit values plus base. len(p) == packedLen(n, w).
func unpack32(out []uint32, p []byte, w int, base uint32) {
	if w == 0 {
		for i := range out {
			out[i] = base
		}
		return
	}
	i := 0
	if simdUnpack != nil && w <= 25 {
		i = simdUnpack(out, p, w, base)
	}
	unpack32Go(out, p, w, base, i)
}

// unpack32Go decodes values from number i on. An unaligned 8-byte load holds at least 57 bits after
// the shift, so it can give several values at once.
func unpack32Go(out []uint32, p []byte, w int, base uint32, i int) {
	mask := uint64(1)<<w - 1
	n := len(out)
	bit := i * w
	per := 57 / w
	for i+per <= n {
		off := bit >> 3
		if off+8 > len(p) {
			break
		}
		v := binary.LittleEndian.Uint64(p[off:]) >> (uint(bit) & 7)
		o := out[i : i+per]
		for k := range o {
			o[k] = uint32(v&mask) + base
			v >>= uint(w)
		}
		i += per
		bit += per * w
	}
	for ; i < n; i++ {
		off := bit >> 3
		var v uint64
		for k := 0; k < 8 && off+k < len(p); k++ {
			v |= uint64(p[off+k]) << (8 * k)
		}
		out[i] = uint32((v>>(uint(bit)&7))&mask) + base
		bit += w
	}
}

// simdUnpack, where the CPU and the build allow it, decodes a prefix of out and returns its length.
var simdUnpack func(out []uint32, p []byte, w int, base uint32) int

// unpack64 is unpack32 for w <= 56.
func unpack64(out []uint64, p []byte, w int, base uint64) {
	if w == 0 {
		for i := range out {
			out[i] = base
		}
		return
	}
	mask := uint64(1)<<w - 1
	bit := 0
	for i := range out {
		off := bit >> 3
		var v uint64
		if off+8 <= len(p) {
			v = binary.LittleEndian.Uint64(p[off:])
		} else {
			for k := 0; k < 8 && off+k < len(p); k++ {
				v |= uint64(p[off+k]) << (8 * k)
			}
		}
		out[i] = ((v >> (uint(bit) & 7)) & mask) + base
		bit += w
	}
}
