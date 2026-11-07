package store

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"slices"
	"strings"
	"sync"
	"unsafe"

	"github.com/klauspost/compress/zstd"
)

// Part format v3. Same prefix as before; the header holds a flat table of sections, the file is
// the concatenation of the sections. Rows are still sorted by (user, ts, lsn) and a part is still a
// pure function of the day's events, so "derived == fresh rebuild" remains a byte comparison.
//
// Rows are cut into blocks of about BlockRows rows that hold whole session fragments, so a block
// can be processed alone: decode the columns a query needs, evaluate, discard. A query's memory is
// bounded by workers x block size, not by the size of the day or of the dataset.
//
// Sections, in file order:
//	part level:  one dictionary per dimension, stable-id dictionary, edge fragments
//	user chunks: sorted user ids, 4096 per chunk, so they can be merged across days from small buffers
//	per block:   numBlockCols columns

// BlockRows is the target rows per block. It is part of the encoding (tests shrink it to exercise
// block boundaries); a single fragment longer than this gets a block of its own.
var BlockRows = 1 << 16

// DefaultCodec is the integer column encoding of new parts.
var DefaultCodec = CodecPacked

const userChunk = 4096

// Per-block columns.
const (
	cTS          = iota // delta to the previous row of the fragment; 0 on a fragment's first row
	cTyp                //
	cFRows              // rows of each fragment
	cFUser              // user code of each fragment, delta to the previous fragment (first: absolute)
	cFFirst             // first event of each fragment, offset from the start of the day
	cFDur               // last - first
	cFPV                //
	cFEntry             //
	cFExit              //
	cStable             //
	cDim0               // + dimension index
	numBlockCols = cDim0 + NumDims
)

// Part-level sections.
const (
	psDict0      = 0
	psStableDict = psDict0 + NumDims
	psEdges      = psStableDict + 1
	psRoll0      = psEdges + 1 // two sections per rollup: counters, user lists
	numPartSecs  = psRoll0 + 2*numRolls
)

const secZstd = byte(1)

type sec3 struct {
	off    uint64
	clen   uint32
	rawLen uint32
	crc    uint32
	flags  byte
}

type blockInfo struct {
	rows, frags, firstFrag, firstRow int
}

// partV3 is the parsed header of a v3 part.
type partV3 struct {
	nUsers  int
	nStable int
	nChunks int
	blocks  []blockInfo
	secs    []sec3 // part level, then user chunks, then numBlockCols per block
	tailOff int64  // start of data
}

func (t *partV3) userSec(i int) int     { return numPartSecs + i }
func (t *partV3) blockSec(b, c int) int { return numPartSecs + t.nChunks + b*numBlockCols + c }

// ---- needed columns ----

type needSet struct {
	ts, typ, user, firstLast, pv, entry, exit, stable bool
	dims                                              uint32
	// preDims are decoded first and handed to pre, which leaves the matching rows in b.sel. If it
	// returns false the block is skipped; if few rows match, other row columns are decoded only at
	// those rows.
	preDims uint32
	pre     func(b *block) bool
}

func (n *needSet) dim(i int) { n.dims |= 1 << i }

// block is one decoded run of whole fragments. Slices are only valid during the callback, and
// only the columns asked for are set.
type block struct {
	sel       []uint32
	rows, nf  int
	firstFrag int // absolute index of the block's first fragment in the view
	frows     []uint32
	fuser     []uint32
	ffirst    []int64
	flast     []int64
	fpv       []uint32
	fentry    []uint32
	fexit     []uint32
	ts        []int64
	typ       []uint32
	stable    []uint32
	dims      [NumDims][]uint32
}

// blockBuf holds the reusable memory of one worker's block.
type blockBuf struct {
	b               block
	raw, dec        []byte
	u32             [numBlockCols][]uint32
	frows, tmp      []uint32
	u64a, u64b      []uint64
	first, last, ts []int64
}

var blockPool = sync.Pool{New: func() any { return &blockBuf{} }}

func growU32(s []uint32, n int) []uint32 {
	if cap(s) < n {
		return make([]uint32, n, n+n/4)
	}
	return s[:n]
}

func growU64(s []uint64, n int) []uint64 {
	if cap(s) < n {
		return make([]uint64, n, n+n/4)
	}
	return s[:n]
}

func growI64(s []int64, n int) []int64 {
	if cap(s) < n {
		return make([]int64, n, n+n/4)
	}
	return s[:n]
}

// ---- dictionaries ----

// strDict is a sorted dictionary as one blob plus offsets, so a dictionary is two allocations and
// not one per string. Get returns a view of the blob.
type strDict struct {
	blob []byte
	off  []uint32 // len n+1
}

func (d *strDict) n() int { return len(d.off) - 1 }

func (d *strDict) Get(i int) string {
	a, b := d.off[i], d.off[i+1]
	if a == b {
		return ""
	}
	return unsafe.String(&d.blob[a], int(b-a))
}

func (d *strDict) size() int { return len(d.blob) + 4*len(d.off) + 64 }

func dictFromStrings(ss []string) *strDict {
	n := 0
	for _, s := range ss {
		n += len(s)
	}
	d := &strDict{blob: make([]byte, 0, n), off: make([]uint32, len(ss)+1)}
	for i, s := range ss {
		d.blob = append(d.blob, s...)
		d.off[i+1] = uint32(len(d.blob))
	}
	return d
}

func encDict3(d []string) []byte {
	n := 0
	for _, s := range d {
		n += len(s) + 2
	}
	b := binary.AppendUvarint(make([]byte, 0, n+8), uint64(len(d)))
	for _, s := range d {
		b = binary.AppendUvarint(b, uint64(len(s)))
	}
	for _, s := range d {
		b = append(b, s...)
	}
	return b
}

func decDict3(b []byte) (*strDict, error) {
	n, k := binary.Uvarint(b)
	if k <= 0 || n == 0 || n > uint64(len(b)) {
		return nil, errors.New("bad dict")
	}
	b = b[k:]
	d := &strDict{off: make([]uint32, n+1)}
	total := uint64(0)
	for i := 0; i < int(n); i++ {
		l, k := binary.Uvarint(b)
		if k <= 0 || l > uint64(len(b)) {
			return nil, errors.New("bad dict")
		}
		b = b[k:]
		total += l
		if total > uint64(len(b))+1<<32 {
			return nil, errors.New("bad dict")
		}
		d.off[i+1] = uint32(total)
	}
	if total != uint64(len(b)) {
		return nil, errors.New("bad dict")
	}
	d.blob = b
	if d.off[1] != 0 {
		return nil, errors.New("bad dict: must start with the empty string")
	}
	for i := 1; i < int(n); i++ {
		if d.Get(i-1) >= d.Get(i) {
			return nil, errors.New("dict not sorted")
		}
	}
	return d, nil
}

// ---- edge fragments ----

// A session can only continue across midnight through the last fragment of a user that ends within
// the gap before midnight, or the first fragment of a user that starts within the gap after it.
// Those few fragments are stored apart, so stitching does not read the fragment columns of the day.
const (
	edgeFirst = uint8(1) // first fragment of its user in the day, starting within the gap after midnight
	edgeLast  = uint8(2) // last fragment of its user in the day, ending within the gap before midnight
)

type edgeTable struct {
	frag  []int32
	flags []uint8
	user  []UUID
	ucode []uint32 // the user's code in this day
	first []int64
	last  []int64
	pv    []uint32
	rows  []uint32
	entry []uint32
	exit  []uint32
}

func (e *edgeTable) n() int { return len(e.frag) }

func computeEdges(t *fragTable, day int64) *edgeTable {
	e := &edgeTable{}
	start, end := day*dayUS, (day+1)*dayUS
	nf := t.n()
	for f := 0; f < nf; f++ {
		var fl uint8
		if (f == 0 || t.user[f-1] != t.user[f]) && t.first[f] < start+gapUS {
			fl |= edgeFirst
		}
		if (f == nf-1 || t.user[f+1] != t.user[f]) && t.last[f] >= end-gapUS {
			fl |= edgeLast
		}
		if fl != 0 {
			e.frag = append(e.frag, int32(f))
			e.flags = append(e.flags, fl)
			e.user = append(e.user, t.users[t.user[f]])
			e.ucode = append(e.ucode, t.user[f])
			e.rows = append(e.rows, t.rows[f+1]-t.rows[f])
			e.first = append(e.first, t.first[f])
			e.last = append(e.last, t.last[f])
			e.pv = append(e.pv, t.pv[f])
			e.entry = append(e.entry, t.entry[f])
			e.exit = append(e.exit, t.exit[f])
		}
	}
	return e
}

func encEdges(e *edgeTable, day int64) []byte {
	b := binary.AppendUvarint(nil, uint64(e.n()))
	var pf int32
	for i := range e.frag {
		b = binary.AppendUvarint(b, uint64(e.frag[i]-pf))
		pf = e.frag[i]
		b = append(b, e.flags[i])
		b = append(b, e.user[i][:]...)
		b = binary.AppendUvarint(b, uint64(e.ucode[i]))
		b = binary.AppendUvarint(b, uint64(e.rows[i]))
		b = binary.AppendVarint(b, e.first[i]-day*dayUS)
		b = binary.AppendVarint(b, e.last[i]-e.first[i])
		b = binary.AppendUvarint(b, uint64(e.pv[i]))
		b = binary.AppendUvarint(b, uint64(e.entry[i]))
		b = binary.AppendUvarint(b, uint64(e.exit[i]))
	}
	return b
}

func decEdges(b []byte, day int64, nf, nPaths int) (*edgeTable, error) {
	bad := errors.New("bad edge table")
	n, k := binary.Uvarint(b)
	if k <= 0 || n > uint64(len(b)) {
		return nil, bad
	}
	b = b[k:]
	e := &edgeTable{frag: make([]int32, n), flags: make([]uint8, n), user: make([]UUID, n), ucode: make([]uint32, n), rows: make([]uint32, n), first: make([]int64, n),
		last: make([]int64, n), pv: make([]uint32, n), entry: make([]uint32, n), exit: make([]uint32, n)}
	var pf uint64
	uv := func() (uint64, bool) {
		v, k := binary.Uvarint(b)
		if k <= 0 {
			return 0, false
		}
		b = b[k:]
		return v, true
	}
	sv := func() (int64, bool) {
		v, k := binary.Varint(b)
		if k <= 0 {
			return 0, false
		}
		b = b[k:]
		return v, true
	}
	for i := 0; i < int(n); i++ {
		d, ok := uv()
		if !ok || (i > 0 && d == 0) || d > uint64(nf) {
			return nil, bad
		}
		pf += d
		if pf >= uint64(nf) || len(b) < 17 {
			return nil, bad
		}
		e.frag[i] = int32(pf)
		e.flags[i] = b[0]
		if b[0] == 0 || b[0] > edgeFirst|edgeLast {
			return nil, bad
		}
		copy(e.user[i][:], b[1:17])
		b = b[17:]
		if i > 0 && compareUUID(e.user[i-1], e.user[i]) > 0 {
			return nil, bad
		}
		uc, ok := uv()
		rw, ok2 := uv()
		if !ok || !ok2 || uc >= uint64(nf) || rw == 0 || rw > 1<<31 {
			return nil, bad
		}
		e.ucode[i], e.rows[i] = uint32(uc), uint32(rw)
		f, ok := sv()
		l, ok2 := sv()
		if !ok || !ok2 || f < 0 || f >= dayUS || l < 0 || f+l >= dayUS {
			return nil, bad
		}
		e.first[i] = f + day*dayUS
		e.last[i] = e.first[i] + l
		pv, ok := uv()
		en, ok2 := uv()
		ex, ok3 := uv()
		if !ok || !ok2 || !ok3 || pv > 1<<31 || en >= uint64(nPaths) || ex >= uint64(nPaths) {
			return nil, bad
		}
		e.pv[i], e.entry[i], e.exit[i] = uint32(pv), uint32(en), uint32(ex)
	}
	if len(b) != 0 {
		return nil, bad
	}
	return e, nil
}

// ---- writer ----

type secOut struct {
	raw   []byte
	comp  []byte
	flags byte
	crc   uint32
	rawL  int
}

// blockRanges cuts the fragments into blocks: [fragment index] boundaries.
func blockRanges(t *fragTable, target int) []int {
	cuts := []int{0}
	nf := t.n()
	start := uint32(0)
	for f := 0; f < nf; f++ {
		if int(t.rows[f+1]-start) >= target && f+1 < nf {
			cuts = append(cuts, f+1)
			start = t.rows[f+1]
		}
	}
	return append(cuts, nf)
}

func encodePartV3(site string, v dayView, version uint32) ([]byte, error) {
	ts, err := v.TS()
	if err != nil {
		return nil, err
	}
	typ, err := v.Typ()
	if err != nil {
		return nil, err
	}
	ft, err := v.Frags()
	if err != nil {
		return nil, err
	}
	sc, sd, err := v.Stable()
	if err != nil {
		return nil, err
	}
	codec := DefaultCodec
	minT, maxT := int64(0), int64(0)
	for i, t := range ts {
		if i == 0 || t < minT {
			minT = t
		}
		if i == 0 || t > maxT {
			maxT = t
		}
	}
	day := v.Day()
	cuts := blockRanges(ft, BlockRows)
	var dimC [NumDims][]uint32
	var dimD [NumDims][]string
	for i := 0; i < NumDims; i++ {
		if dimC[i], dimD[i], err = v.Dim(i); err != nil {
			return nil, err
		}
	}
	enc := newEncoder()
	defer encoderPool.Put(enc)
	var out []byte
	var table []sec3
	add := func(raw []byte, wantZstd bool, tryZstd bool) {
		s := sec3{rawLen: uint32(len(raw)), off: uint64(len(out))}
		stored := raw
		if len(raw) > 0 && (wantZstd || tryZstd) {
			c := enc.EncodeAll(raw, nil)
			if wantZstd || len(c) < len(raw)-len(raw)/8 {
				stored = c
				s.flags |= secZstd
			}
		}
		s.clen = uint32(len(stored))
		s.crc = crc32.Checksum(stored, castagnoli)
		out = append(out, stored...)
		table = append(table, s)
	}
	fixed := codec == CodecFixedZstd
	tryz := codec == CodecPackedZstd
	for i := 0; i < NumDims; i++ {
		add(encDict3(dimD[i]), true, false)
	}
	add(encUUIDs(sd), fixed, tryz)
	edges := computeEdges(ft, day)
	add(encEdges(edges, day), true, false)
	rolls := buildRollups(ft, typ, edges, &dimC, &dimD)
	for _, rb := range rolls {
		counters, lists := rb.encode()
		add(counters, false, tryz || fixed)
		add(lists, false, tryz || fixed)
	}
	nChunks := (len(ft.users) + userChunk - 1) / userChunk
	for c := 0; c < nChunks; c++ {
		add(encUUIDs(ft.users[c*userChunk:min((c+1)*userChunk, len(ft.users))]), fixed, tryz)
	}
	var head []byte
	head = appendStr(head, site)
	head = binary.AppendVarint(head, day)
	head = binary.AppendUvarint(head, uint64(len(ts)))
	head = binary.AppendVarint(head, minT)
	head = binary.AppendVarint(head, maxT)
	head = binary.AppendUvarint(head, uint64(len(ft.users)))
	head = binary.AppendUvarint(head, uint64(len(sd)))
	head = binary.AppendUvarint(head, uint64(len(cuts)-1))
	var u32a []uint32
	var u64a []uint64
	var col []byte
	for b := 0; b+1 < len(cuts); b++ {
		f0, f1 := cuts[b], cuts[b+1]
		r0, r1 := int(ft.rows[f0]), int(ft.rows[f1])
		head = binary.AppendUvarint(head, uint64(r1-r0))
		head = binary.AppendUvarint(head, uint64(f1-f0))
		nr, nf := r1-r0, f1-f0
		// ts: delta inside a fragment
		u64a = growU64(u64a, nr)
		for f := f0; f < f1; f++ {
			a, z := int(ft.rows[f]), int(ft.rows[f+1])
			u64a[a-r0] = 0
			for r := a + 1; r < z; r++ {
				u64a[r-r0] = uint64(ts[r] - ts[r-1])
			}
		}
		add(encodeU64s(col[:0], u64a), fixed, tryz)
		u32a = growU32(u32a, nr)
		for r := r0; r < r1; r++ {
			u32a[r-r0] = uint32(typ[r])
		}
		add(encodeU32s(col[:0], u32a, codec), fixed, tryz)
		u32a = growU32(u32a, nf)
		for f := f0; f < f1; f++ {
			u32a[f-f0] = ft.rows[f+1] - ft.rows[f]
		}
		add(encodeU32s(col[:0], u32a, codec), fixed, tryz)
		prev := uint32(0)
		for f := f0; f < f1; f++ {
			u32a[f-f0] = ft.user[f] - prev
			prev = ft.user[f]
		}
		add(encodeU32s(col[:0], u32a, codec), fixed, tryz)
		u64a = growU64(u64a, nf)
		for f := f0; f < f1; f++ {
			u64a[f-f0] = uint64(ft.first[f] - day*dayUS)
		}
		add(encodeU64s(col[:0], u64a), fixed, tryz)
		for f := f0; f < f1; f++ {
			u64a[f-f0] = uint64(ft.last[f] - ft.first[f])
		}
		add(encodeU64s(col[:0], u64a), fixed, tryz)
		add(encodeU32s(col[:0], ft.pv[f0:f1], codec), fixed, tryz)
		add(encodeU32s(col[:0], ft.entry[f0:f1], codec), fixed, tryz)
		add(encodeU32s(col[:0], ft.exit[f0:f1], codec), fixed, tryz)
		add(encodeU32s(col[:0], sc[r0:r1], codec), fixed, tryz)
		for i := 0; i < NumDims; i++ {
			add(encodeU32s(col[:0], dimC[i][r0:r1], codec), fixed, tryz)
		}
	}
	head = binary.AppendUvarint(head, uint64(len(table)))
	for _, s := range table {
		head = binary.AppendUvarint(head, s.off)
		head = binary.AppendUvarint(head, uint64(s.clen))
		head = binary.AppendUvarint(head, uint64(s.rawLen))
		head = binary.LittleEndian.AppendUint32(head, s.crc)
		head = append(head, s.flags)
	}
	res := make([]byte, prefixSize, prefixSize+len(head)+len(out))
	copy(res, partMagic)
	binary.LittleEndian.PutUint32(res[8:], version)
	binary.LittleEndian.PutUint32(res[12:], uint32(len(head)))
	binary.LittleEndian.PutUint32(res[16:], crc32.Checksum(head, castagnoli))
	res = append(res, head...)
	return append(res, out...), nil
}

// ---- reader ----

func parseHeaderV3(p *part, h []byte, dataOff, fileSize int64) error {
	bad := fmt.Errorf("%w: bad header", ErrPartCorrupt)
	var err error
	if p.site, h, err = readStr(h); err != nil {
		return bad
	}
	var k int
	if p.day, k = binary.Varint(h); k <= 0 {
		return bad
	}
	h = h[k:]
	uv := func() (uint64, bool) {
		v, k := binary.Uvarint(h)
		if k <= 0 {
			return 0, false
		}
		h = h[k:]
		return v, true
	}
	rows, ok := uv()
	if !ok || rows > 1<<31 {
		return bad
	}
	p.rows = int(rows)
	if p.minTS, k = binary.Varint(h); k <= 0 {
		return bad
	}
	h = h[k:]
	if p.maxTS, k = binary.Varint(h); k <= 0 {
		return bad
	}
	h = h[k:]
	nu, ok := uv()
	ns, ok2 := uv()
	nb, ok3 := uv()
	if !ok || !ok2 || !ok3 || nu > 1<<31 || ns > 1<<31 || nb > uint64(len(h)) {
		return bad
	}
	t := &partV3{nUsers: int(nu), nStable: int(ns), nChunks: (int(nu) + userChunk - 1) / userChunk}
	t.blocks = make([]blockInfo, nb)
	rsum, fsum := 0, 0
	for i := range t.blocks {
		r, ok := uv()
		f, ok2 := uv()
		if !ok || !ok2 || r == 0 || f == 0 || f > r || r > rows {
			return bad
		}
		t.blocks[i] = blockInfo{rows: int(r), frags: int(f), firstRow: rsum, firstFrag: fsum}
		rsum += int(r)
		fsum += int(f)
	}
	if rsum != p.rows {
		return bad
	}
	nsec, ok := uv()
	if !ok || nsec != uint64(numPartSecs+t.nChunks+int(nb)*numBlockCols) {
		return bad
	}
	t.secs = make([]sec3, nsec)
	for i := range t.secs {
		s := &t.secs[i]
		off, ok := uv()
		cl, ok2 := uv()
		rl, ok3 := uv()
		if !ok || !ok2 || !ok3 || len(h) < 5 || cl > 1<<32-1 || rl > 1<<32-1 {
			return bad
		}
		s.off, s.clen, s.rawLen = off, uint32(cl), uint32(rl)
		s.crc = binary.LittleEndian.Uint32(h)
		s.flags = h[4]
		h = h[5:]
		if s.flags > secZstd || (s.flags == 0 && cl != rl) {
			return bad
		}
		if off > uint64(fileSize) || uint64(dataOff)+off+cl > uint64(fileSize) {
			return fmt.Errorf("%w: section %d outside file", ErrPartCorrupt, i)
		}
	}
	if len(h) != 0 {
		return bad
	}
	t.tailOff = dataOff
	p.v3 = t
	p.dataOff = dataOff
	p.size = fileSize
	return nil
}

// readSec reads, checks and decompresses section i. The result may alias buf.raw or buf.dec and is
// valid until the next call with the same buffer.
func (p *part) readSec(i int, buf *blockBuf) ([]byte, error) {
	s := &p.v3.secs[i]
	if cap(buf.raw) < int(s.clen) {
		buf.raw = make([]byte, s.clen, int(s.clen)+int(s.clen)/4)
	}
	raw := buf.raw[:s.clen]
	if s.clen > 0 {
		if _, err := p.f.ReadAt(raw, p.dataOff+int64(s.off)); err != nil {
			return nil, fmt.Errorf("%s: section %d: %w", p.path, i, err)
		}
	}
	if crc32.Checksum(raw, castagnoli) != s.crc {
		return nil, fmt.Errorf("%w: %s: section %d: crc mismatch", ErrPartCorrupt, p.path, i)
	}
	if s.flags&secZstd == 0 {
		return raw, nil
	}
	if cap(buf.dec) < int(s.rawLen) {
		if uint64(s.rawLen) > maxSectionRaw {
			return nil, fmt.Errorf("%w: %s: section %d too large", ErrPartCorrupt, p.path, i)
		}
		buf.dec = make([]byte, 0, int(s.rawLen)+int(s.rawLen)/4)
	}
	d := zstdDecPool.Get().(*zstd.Decoder)
	defer zstdDecPool.Put(d)
	out, err := d.DecodeAll(raw, buf.dec[:0])
	if err != nil {
		return nil, fmt.Errorf("%w: %s: section %d: %v", ErrPartCorrupt, p.path, i, err)
	}
	if len(out) != int(s.rawLen) {
		return nil, fmt.Errorf("%w: %s: section %d: raw length mismatch", ErrPartCorrupt, p.path, i)
	}
	return out, nil
}

func (p *part) corrupt(what string, err error) error {
	return fmt.Errorf("%w: %s: %s: %v", ErrPartCorrupt, p.path, what, err)
}

// Dict returns dictionary i through the small dictionary cache.
func (p *part) Dict(i int) (*strDict, error) {
	if p.v3 == nil {
		_, d, err := p.dimDict(i)
		if err != nil {
			return nil, err
		}
		return dictFromStrings(d), nil
	}
	v, err := p.col(dictName(i), func() (any, int, error) {
		buf := blockPool.Get().(*blockBuf)
		defer blockPool.Put(buf)
		b, err := p.readSec(psDict0+i, buf)
		if err != nil {
			return nil, 0, err
		}
		d, err := decDict3(slices.Clone(b))
		if err != nil {
			return nil, 0, err
		}
		return d, d.size(), nil
	})
	if err != nil {
		return nil, err
	}
	return v.(*strDict), nil
}

var dictNames = func() [NumDims]string {
	var out [NumDims]string
	for i := range out {
		out[i] = "d3." + DimNames[i]
	}
	return out
}()

func dictName(i int) string { return dictNames[i] }

func (p *part) NumUsers() (int, error) {
	if p.v3 != nil {
		return p.v3.nUsers, nil
	}
	ft, err := p.Frags()
	if err != nil {
		return 0, err
	}
	return len(ft.users), nil
}

func (p *part) UserChunks() (int, error) {
	if p.v3 != nil {
		return p.v3.nChunks, nil
	}
	return 1, nil
}

// UserChunk returns chunk i of the sorted user list, freshly allocated and validated.
func (p *part) UserChunk(i int) ([]UUID, error) {
	if p.v3 == nil {
		ft, err := p.Frags()
		if err != nil {
			return nil, err
		}
		return ft.users, nil
	}
	if i < 0 || i >= p.v3.nChunks {
		return nil, nil
	}
	buf := blockPool.Get().(*blockBuf)
	defer blockPool.Put(buf)
	b, err := p.readSec(p.v3.userSec(i), buf)
	if err != nil {
		return nil, err
	}
	want := min(p.v3.nUsers-i*userChunk, userChunk)
	if len(b) != 16*want {
		return nil, p.corrupt("user chunk", errors.New("bad length"))
	}
	u, err := decUUIDs(b)
	if err != nil {
		return nil, p.corrupt("user chunk", err)
	}
	return u, nil
}

func (p *part) StableDict() ([]UUID, error) {
	if p.v3 == nil {
		_, d, err := p.Stable()
		return d, err
	}
	buf := blockPool.Get().(*blockBuf)
	defer blockPool.Put(buf)
	b, err := p.readSec(psStableDict, buf)
	if err != nil {
		return nil, err
	}
	if len(b) != 16*p.v3.nStable {
		return nil, p.corrupt("stable dictionary", errors.New("bad length"))
	}
	d, err := decUUIDs(b)
	if err != nil {
		return nil, p.corrupt("stable dictionary", err)
	}
	if len(d) == 0 || d[0] != (UUID{}) {
		return nil, p.corrupt("stable dictionary", errors.New("must start with the zero id"))
	}
	return d, nil
}

func (p *part) Edges() (*edgeTable, error) {
	if p.v3 == nil {
		ft, err := p.Frags()
		if err != nil {
			return nil, err
		}
		return computeEdges(ft, p.day), nil
	}
	pd, err := p.Dict(DimPath)
	if err != nil {
		return nil, err
	}
	buf := blockPool.Get().(*blockBuf)
	defer blockPool.Put(buf)
	b, err := p.readSec(psEdges, buf)
	if err != nil {
		return nil, err
	}
	nf := 0
	if n := len(p.v3.blocks); n > 0 {
		last := p.v3.blocks[n-1]
		nf = last.firstFrag + last.frags
	}
	e, err := decEdges(b, p.day, nf, pd.n())
	if err != nil {
		return nil, p.corrupt("edges", err)
	}
	return e, nil
}

func maxU32(v []uint32) uint32 {
	var m uint32
	for _, x := range v {
		if x > m {
			m = x
		}
	}
	return m
}

// readBlock decodes the wanted columns of block bi into buf and validates what the query loops
// rely on: after this, arbitrary file contents cannot make a query index out of range.
func (p *part) readBlock(bi int, need needSet, buf *blockBuf) (*block, error) {
	t := p.v3
	info := t.blocks[bi]
	b := &buf.b
	*b = block{rows: info.rows, nf: info.frags, firstFrag: info.firstFrag}
	u32col := func(c, n int) ([]uint32, error) {
		raw, err := p.readSec(t.blockSec(bi, c), buf)
		if err != nil {
			return nil, err
		}
		buf.u32[c] = growU32(buf.u32[c], n)
		if err := decodeU32s(raw, buf.u32[c]); err != nil {
			return nil, p.corrupt(fmt.Sprintf("block %d column %d", bi, c), err)
		}
		return buf.u32[c], nil
	}
	cnt, err := u32col(cFRows, info.frags)
	if err != nil {
		return nil, err
	}
	buf.frows = growU32(buf.frows, info.frags+1)
	sum := uint64(0)
	buf.frows[0] = 0
	zero := uint32(0)
	for f, c := range cnt {
		sum += uint64(c)
		buf.frows[f+1] = uint32(sum)
		if c == 0 {
			zero = 1
		}
	}
	if sum != uint64(info.rows) || zero != 0 {
		return nil, p.corrupt("fragments", errors.New("rows do not cover the block"))
	}
	b.frows = buf.frows
	dimCol := func(i int) error {
		d, err := p.Dict(i)
		if err != nil {
			return err
		}
		if b.dims[i], err = u32col(cDim0+i, info.rows); err != nil {
			return err
		}
		if int64(maxU32(b.dims[i])) >= int64(d.n()) {
			return p.corrupt("codes", errors.New("out of range"))
		}
		return nil
	}
	var sparse []uint32
	if need.pre != nil {
		for i := 0; i < NumDims; i++ {
			if need.preDims&(1<<i) != 0 {
				if err := dimCol(i); err != nil {
					return nil, err
				}
			}
		}
		if !need.pre(b) {
			return nil, nil
		}
		if len(b.sel) < info.rows/8 {
			sparse = b.sel
		}
	}
	rowCol := func(c int) ([]uint32, uint32, error) { // the column and its largest value
		if sparse == nil {
			col, err := u32col(c, info.rows)
			if err != nil {
				return nil, 0, err
			}
			return col, maxU32(col), nil
		}
		raw, err := p.readSec(t.blockSec(bi, c), buf)
		if err != nil {
			return nil, 0, err
		}
		buf.u32[c] = growU32(buf.u32[c], info.rows)
		m, err := decodeU32sAt(raw, buf.u32[c], sparse)
		if err != nil {
			return nil, 0, p.corrupt(fmt.Sprintf("block %d column %d", bi, c), err)
		}
		return buf.u32[c], m, nil
	}
	if need.user {
		d, err := u32col(cFUser, info.frags)
		if err != nil {
			return nil, err
		}
		u := uint64(0)
		for i, x := range d {
			u += uint64(x)
			if u >= uint64(t.nUsers) {
				return nil, p.corrupt("fragments", errors.New("user out of range"))
			}
			d[i] = uint32(u)
		}
		b.fuser = d
	}
	start := p.day * dayUS
	if need.firstLast || need.ts {
		for pass, c := range [2]int{cFFirst, cFDur} {
			raw, err := p.readSec(t.blockSec(bi, c), buf)
			if err != nil {
				return nil, err
			}
			if pass == 0 {
				buf.u64a = growU64(buf.u64a, info.frags)
				err = decodeU64s(raw, buf.u64a)
			} else {
				buf.u64b = growU64(buf.u64b, info.frags)
				err = decodeU64s(raw, buf.u64b)
			}
			if err != nil {
				return nil, p.corrupt("fragment times", err)
			}
		}
		buf.first = growI64(buf.first, info.frags)
		buf.last = growI64(buf.last, info.frags)
		var over uint64
		for f := range buf.first {
			a, d := buf.u64a[f], buf.u64b[f]
			over |= a | d | (a + d)
			buf.first[f] = start + int64(a)
			buf.last[f] = start + int64(a+d)
			if a+d >= uint64(dayUS) {
				over = 1 << 63
			}
		}
		if over>>62 != 0 {
			return nil, p.corrupt("fragment times", errors.New("outside the day"))
		}
		b.ffirst, b.flast = buf.first, buf.last
	}
	if need.ts {
		raw, err := p.readSec(t.blockSec(bi, cTS), buf)
		if err != nil {
			return nil, err
		}
		buf.u64a = growU64(buf.u64a, info.rows)
		if err := decodeU64s(raw, buf.u64a); err != nil {
			return nil, p.corrupt("timestamps", err)
		}
		buf.ts = growI64(buf.ts, info.rows)
		bad := false
		for f := 0; f < info.frags; f++ {
			a, z := buf.frows[f], buf.frows[f+1]
			cur := buf.first[f]
			for r := a; r < z; r++ {
				d := buf.u64a[r]
				if d >= uint64(dayUS) {
					bad = true
					break
				}
				cur += int64(d)
				buf.ts[r] = cur
			}
			if bad || cur >= start+dayUS {
				return nil, p.corrupt("timestamps", errors.New("outside the day"))
			}
		}
		b.ts = buf.ts
	}
	if need.typ {
		var m uint32
		if b.typ, m, err = rowCol(cTyp); err != nil {
			return nil, err
		}
		if m > uint32(TypeCustom) {
			return nil, p.corrupt("types", errors.New("bad event type"))
		}
	}
	if need.pv {
		if b.fpv, err = u32col(cFPV, info.frags); err != nil {
			return nil, err
		}
		for f, x := range b.fpv {
			if x > cnt[f] {
				return nil, p.corrupt("fragments", errors.New("more pageviews than rows"))
			}
		}
	}
	if need.entry || need.exit {
		pd, err := p.Dict(DimPath)
		if err != nil {
			return nil, err
		}
		if need.entry {
			if b.fentry, err = u32col(cFEntry, info.frags); err != nil {
				return nil, err
			}
			if int64(maxU32(b.fentry)) >= int64(pd.n()) {
				return nil, p.corrupt("fragments", errors.New("bad entry page"))
			}
		}
		if need.exit {
			if b.fexit, err = u32col(cFExit, info.frags); err != nil {
				return nil, err
			}
			if int64(maxU32(b.fexit)) >= int64(pd.n()) {
				return nil, p.corrupt("fragments", errors.New("bad exit page"))
			}
		}
	}
	if need.stable {
		if b.stable, err = u32col(cStable, info.rows); err != nil {
			return nil, err
		}
		if int64(maxU32(b.stable)) >= int64(t.nStable) {
			return nil, p.corrupt("stable codes", errors.New("out of range"))
		}
	}
	for i := 0; i < NumDims; i++ {
		if need.dims&(1<<i) == 0 {
			continue
		}
		if need.preDims&(1<<i) != 0 {
			continue
		}
		d, err := p.Dict(i)
		if err != nil {
			return nil, err
		}
		var m uint32
		if b.dims[i], m, err = rowCol(cDim0 + i); err != nil {
			return nil, err
		}
		if int64(m) >= int64(d.n()) {
			return nil, p.corrupt("codes", errors.New("out of range"))
		}
	}
	return b, nil
}

// Blocks streams the part: one block at a time, from a pooled buffer.
func (p *part) Blocks(need needSet, fn func(*block) error) error {
	if p.v3 == nil {
		return fullBlocks(p, need, fn)
	}
	buf := blockPool.Get().(*blockBuf)
	defer blockPool.Put(buf)
	for bi := range p.v3.blocks {
		b, err := p.readBlock(bi, need, buf)
		if err != nil {
			return err
		}
		if b == nil {
			continue
		}
		if err := fn(b); err != nil {
			return err
		}
	}
	return nil
}

// fullBlocks presents a view with materialized columns (a merge with the tail, or a v1/v2 part)
// as a single block.
func fullBlocks(v dayView, need needSet, fn func(*block) error) error {
	ft, err := v.Frags()
	if err != nil {
		return err
	}
	b := &block{rows: v.Rows(), nf: ft.n(), frows: ft.rows, fuser: ft.user, ffirst: ft.first, flast: ft.last, fpv: ft.pv, fentry: ft.entry, fexit: ft.exit}
	if need.ts {
		if b.ts, err = v.TS(); err != nil {
			return err
		}
	}
	if need.typ {
		typ, err := v.Typ()
		if err != nil {
			return err
		}
		buf := blockPool.Get().(*blockBuf)
		defer blockPool.Put(buf)
		buf.tmp = growU32(buf.tmp, len(typ))
		for i, t := range typ {
			buf.tmp[i] = uint32(t)
		}
		b.typ = buf.tmp
	}
	if need.stable {
		if b.stable, _, err = v.Stable(); err != nil {
			return err
		}
	}
	for i := 0; i < NumDims; i++ {
		if need.dims&(1<<i) != 0 {
			if b.dims[i], _, err = v.Dim(i); err != nil {
				return err
			}
		}
	}
	if b.rows == 0 {
		return nil
	}
	if need.pre != nil && !need.pre(b) {
		return nil
	}
	return fn(b)
}

// ---- full columns of a v3 part: compaction and Scan, never cached ----

func (p *part) eachBlock(need needSet, fn func(*block) error) error {
	return p.Blocks(need, fn)
}

func (p *part) tsV3() ([]int64, error) {
	out := make([]int64, 0, p.rows)
	err := p.eachBlock(needSet{ts: true}, func(b *block) error { out = append(out, b.ts...); return nil })
	return out, err
}

func (p *part) typV3() ([]uint8, error) {
	out := make([]uint8, 0, p.rows)
	err := p.eachBlock(needSet{typ: true}, func(b *block) error {
		for _, t := range b.typ {
			out = append(out, uint8(t))
		}
		return nil
	})
	return out, err
}

func (p *part) usersAll() ([]UUID, error) {
	out := make([]UUID, 0, p.v3.nUsers)
	for i := 0; i < p.v3.nChunks; i++ {
		u, err := p.UserChunk(i)
		if err != nil {
			return nil, err
		}
		if len(out) > 0 && len(u) > 0 && !uuidLess(out[len(out)-1], u[0]) {
			return nil, p.corrupt("users", errors.New("not sorted"))
		}
		out = append(out, u...)
	}
	return out, nil
}

func (p *part) fragsV3() (*fragTable, error) {
	users, err := p.usersAll()
	if err != nil {
		return nil, err
	}
	nf := 0
	for _, b := range p.v3.blocks {
		nf += b.frags
	}
	t := &fragTable{users: users, rows: make([]uint32, 0, nf+1), user: make([]uint32, 0, nf), first: make([]int64, 0, nf),
		last: make([]int64, 0, nf), pv: make([]uint32, 0, nf), entry: make([]uint32, 0, nf), exit: make([]uint32, 0, nf)}
	base := uint32(0)
	err = p.eachBlock(needSet{user: true, firstLast: true, pv: true, entry: true, exit: true}, func(b *block) error {
		for f := 0; f < b.nf; f++ {
			t.rows = append(t.rows, base+b.frows[f])
		}
		base += uint32(b.rows)
		t.user = append(t.user, b.fuser...)
		t.first = append(t.first, b.ffirst...)
		t.last = append(t.last, b.flast...)
		t.pv = append(t.pv, b.fpv...)
		t.entry = append(t.entry, b.fentry...)
		t.exit = append(t.exit, b.fexit...)
		return nil
	})
	if err != nil {
		return nil, err
	}
	t.rows = append(t.rows, base)
	if int(base) != p.rows {
		return nil, p.corrupt("fragments", errors.New("rows do not cover the part"))
	}
	for f := 1; f < nf; f++ {
		if t.user[f] < t.user[f-1] {
			return nil, p.corrupt("fragments", errors.New("users not ascending"))
		}
	}
	return t, nil
}

func (p *part) dimV3(i int) ([]uint32, []string, error) {
	d, err := p.Dict(i)
	if err != nil {
		return nil, nil, err
	}
	strs := make([]string, d.n())
	for k := range strs {
		strs[k] = strings.Clone(d.Get(k))
	}
	out := make([]uint32, 0, p.rows)
	var need needSet
	need.dim(i)
	err = p.eachBlock(need, func(b *block) error { out = append(out, b.dims[i]...); return nil })
	return out, strs, err
}

func (p *part) stableV3() ([]uint32, []UUID, error) {
	d, err := p.StableDict()
	if err != nil {
		return nil, nil, err
	}
	out := make([]uint32, 0, p.rows)
	err = p.eachBlock(needSet{stable: true}, func(b *block) error { out = append(out, b.stable...); return nil })
	return out, d, err
}
