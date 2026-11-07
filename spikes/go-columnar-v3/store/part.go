package store

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"sync"

	"container/list"

	"github.com/klauspost/compress/zstd"
)

// Part file: fixed prefix [magic 8][version u32][header len u32][header crc u32], the header
// (site, day, rows, ts range, section directory), then the zstd-compressed sections.
// A part is a pure function of the ordered events of one (site, UTC day): compaction and a fresh
// rebuild produce identical bytes, which is what the crash test compares.

const (
	partMagic   = "HMBLPART"
	PartVersion = uint32(3) // v1 had no stable-id sections; v2 had whole-column zstd sections; see part3.go
	prefixSize  = 8 + 4 + 4 + 4
	maxHeader   = 16 << 20
)

// ErrPartCorrupt is returned when a derived file fails validation. Repair rebuilds it from the log.
var ErrPartCorrupt = errors.New("part corrupt")

var encoderPool = sync.Pool{}

func newEncoder() *zstd.Encoder {
	if e, ok := encoderPool.Get().(*zstd.Encoder); ok {
		return e
	}
	e, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1), zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithSingleSegment(true))
	if err != nil {
		panic(err)
	}
	return e
}

// fragTable holds session fragments: maximal runs of a user's events within a part with gaps of at
// most 30 minutes. They depend only on the part's own events; stitch.go links them across midnight.
type fragTable struct {
	rows  []uint32 // len nf+1: rows[f]..rows[f+1] are the rows of fragment f
	user  []uint32 // code into users
	users []UUID   // sorted
	first []int64  // ts of first event of any type
	last  []int64
	pv    []uint32
	entry []uint32 // path code of first pageview, 0 ("") if none
	exit  []uint32
}

func (t *fragTable) n() int { return len(t.user) }

// dayView is the read interface shared by files and by file+tail merges.
type dayView interface {
	ID() uint64
	Day() int64
	Rows() int
	TS() ([]int64, error)
	Typ() ([]uint8, error)
	Frags() (*fragTable, error)
	Stable() ([]uint32, []UUID, error)
	Dim(i int) ([]uint32, []string, error)

	// The streaming read path used by queries; see part3.go.
	Dict(i int) (*strDict, error)
	Blocks(need needSet, fn func(*block) error) error
	Edges() (*edgeTable, error)
	NumUsers() (int, error)
	UserChunks() (int, error)
	UserChunk(i int) ([]UUID, error)
	StableDict() ([]UUID, error)
}

// ---- section encoding ----

func encCodes(codes []uint32, dictLen int) []byte {
	if dictLen <= 1<<16 {
		b := make([]byte, 1+2*len(codes))
		b[0] = 2
		for i, c := range codes {
			binary.LittleEndian.PutUint16(b[1+2*i:], uint16(c))
		}
		return b
	}
	b := make([]byte, 1+4*len(codes))
	b[0] = 4
	for i, c := range codes {
		binary.LittleEndian.PutUint32(b[1+4*i:], c)
	}
	return b
}

func decCodes(b []byte, want, dictLen int) ([]uint32, error) {
	if len(b) < 1 {
		return nil, errors.New("empty codes")
	}
	w := int(b[0])
	if (w != 2 && w != 4) || len(b) != 1+w*want {
		return nil, errors.New("bad codes length")
	}
	out := make([]uint32, want)
	b = b[1:]
	for i := range out {
		var c uint32
		if w == 2 {
			c = uint32(binary.LittleEndian.Uint16(b[2*i:]))
		} else {
			c = binary.LittleEndian.Uint32(b[4*i:])
		}
		if int(c) >= dictLen {
			return nil, errors.New("code out of range")
		}
		out[i] = c
	}
	return out, nil
}

func encDict(d []string) []byte {
	b := binary.AppendUvarint(nil, uint64(len(d)))
	for _, s := range d {
		b = appendStr(b, s)
	}
	return b
}

func decDict(b []byte) ([]string, error) {
	n, k := binary.Uvarint(b)
	if k <= 0 || n == 0 || n > uint64(len(b)) {
		return nil, errors.New("bad dict")
	}
	b = b[k:]
	out := make([]string, n)
	var err error
	for i := range out {
		if out[i], b, err = readStr(b); err != nil {
			return nil, err
		}
		if i > 0 && out[i-1] >= out[i] {
			return nil, errors.New("dict not sorted")
		}
	}
	if out[0] != "" || len(b) != 0 {
		return nil, errors.New("bad dict")
	}
	return out, nil
}

func encUUIDs(d []UUID) []byte {
	b := make([]byte, 0, 16*len(d))
	for i := range d {
		b = append(b, d[i][:]...)
	}
	return b
}

func decUUIDs(b []byte) ([]UUID, error) {
	if len(b)%16 != 0 {
		return nil, errors.New("bad uuid list")
	}
	out := make([]UUID, len(b)/16)
	for i := range out {
		copy(out[i][:], b[16*i:])
		if i > 0 && !uuidLess(out[i-1], out[i]) {
			return nil, errors.New("uuid list not sorted")
		}
	}
	return out, nil
}

func uuidLess(a, b UUID) bool { return string(a[:]) < string(b[:]) }

func encDelta(v []int64) []byte {
	b := make([]byte, 0, len(v)*3)
	var p int64
	for _, x := range v {
		b = binary.AppendVarint(b, x-p)
		p = x
	}
	return b
}

func decDelta(b []byte, want int) ([]int64, error) {
	out := make([]int64, want)
	var p int64
	for i := range out {
		d, k := binary.Varint(b)
		if k <= 0 {
			return nil, errors.New("bad delta column")
		}
		b = b[k:]
		p += d
		out[i] = p
	}
	if len(b) != 0 {
		return nil, errors.New("trailing bytes in delta column")
	}
	return out, nil
}

func encU32s(v []uint32) []byte {
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[4*i:], x)
	}
	return b
}

func decU32s(b []byte, want int) ([]uint32, error) {
	if len(b) != 4*want {
		return nil, errors.New("bad u32 column")
	}
	out := make([]uint32, want)
	for i := range out {
		out[i] = binary.LittleEndian.Uint32(b[4*i:])
	}
	return out, nil
}

type section struct {
	name string
	data []byte
}

// viewSections serializes a view's columns in the canonical section order.
func viewSections(v dayView, version uint32) ([]section, int64, int64, error) {
	ts, err := v.TS()
	if err != nil {
		return nil, 0, 0, err
	}
	typ, err := v.Typ()
	if err != nil {
		return nil, 0, 0, err
	}
	ft, err := v.Frags()
	if err != nil {
		return nil, 0, 0, err
	}
	minT, maxT := int64(0), int64(0)
	for i, t := range ts {
		if i == 0 || t < minT {
			minT = t
		}
		if i == 0 || t > maxT {
			maxT = t
		}
	}
	secs := []section{
		{"ts", encDelta(ts)},
		{"typ", typ},
		{"users", encUUIDs(ft.users)},
		{"f.rows", encU32s(ft.rows)},
		{"f.user", encU32s(ft.user)},
		{"f.first", encDelta(ft.first)},
		{"f.last", encDelta(ft.last)},
		{"f.pv", encU32s(ft.pv)},
		{"f.entry", encU32s(ft.entry)},
		{"f.exit", encU32s(ft.exit)},
	}
	if version >= 2 {
		sc, sd, err := v.Stable()
		if err != nil {
			return nil, 0, 0, err
		}
		secs = append(secs, section{"stable.dict", encUUIDs(sd)}, section{"stable.codes", encCodes(sc, len(sd))})
	}
	for i := 0; i < NumDims; i++ {
		c, d, err := v.Dim(i)
		if err != nil {
			return nil, 0, 0, err
		}
		secs = append(secs, section{"d." + DimNames[i] + ".dict", encDict(d)}, section{"d." + DimNames[i] + ".codes", encCodes(c, len(d))})
	}
	return secs, minT, maxT, nil
}

// encodePart turns a view into the bytes of a part file. Deterministic.
func encodePart(site string, v dayView, version uint32) ([]byte, error) {
	if version >= 3 {
		return encodePartV3(site, v, version)
	}
	secs, minT, maxT, err := viewSections(v, version)
	if err != nil {
		return nil, err
	}
	enc := newEncoder()
	defer encoderPool.Put(enc)
	comp := make([][]byte, len(secs))
	for i, s := range secs {
		comp[i] = enc.EncodeAll(s.data, nil)
	}
	h := appendStr(nil, site)
	h = binary.AppendVarint(h, v.Day())
	h = binary.AppendUvarint(h, uint64(v.Rows()))
	h = binary.AppendVarint(h, minT)
	h = binary.AppendVarint(h, maxT)
	h = binary.AppendUvarint(h, uint64(len(secs)))
	off := uint64(0)
	for i, s := range secs {
		h = appendStr(h, s.name)
		h = binary.AppendUvarint(h, off)
		h = binary.AppendUvarint(h, uint64(len(comp[i])))
		h = binary.AppendUvarint(h, uint64(len(s.data)))
		h = binary.LittleEndian.AppendUint32(h, crc32.Checksum(comp[i], castagnoli))
		off += uint64(len(comp[i]))
	}
	out := make([]byte, prefixSize, prefixSize+len(h)+int(off))
	copy(out, partMagic)
	binary.LittleEndian.PutUint32(out[8:], version)
	binary.LittleEndian.PutUint32(out[12:], uint32(len(h)))
	binary.LittleEndian.PutUint32(out[16:], crc32.Checksum(h, castagnoli))
	out = append(out, h...)
	for _, c := range comp {
		out = append(out, c...)
	}
	return out, nil
}

// ---- decoded column cache ----

type cacheKey struct {
	part uint64
	name string
}

type cacheEnt struct {
	key  cacheKey
	val  any
	size int
}

// colCache is a byte-bounded LRU of decoded columns. Evicted slices stay valid for
// queries that still hold them; the GC frees them afterwards.
type colCache struct {
	mu     sync.Mutex
	budget int
	used   int
	ll     *list.List
	m      map[cacheKey]*list.Element
}

func newColCache(budget int) *colCache {
	return &colCache{budget: budget, ll: list.New(), m: map[cacheKey]*list.Element{}}
}

func (c *colCache) get(k cacheKey) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.m[k]; ok {
		c.ll.MoveToFront(e)
		return e.Value.(*cacheEnt).val, true
	}
	return nil, false
}

func (c *colCache) put(k cacheKey, v any, size int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[k]; ok {
		return
	}
	c.m[k] = c.ll.PushFront(&cacheEnt{k, v, size})
	c.used += size
	for c.used > c.budget && c.ll.Len() > 1 {
		e := c.ll.Back()
		ce := e.Value.(*cacheEnt)
		c.ll.Remove(e)
		delete(c.m, ce.key)
		c.used -= ce.size
	}
}

func (c *colCache) purge(part uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for e := c.ll.Front(); e != nil; {
		n := e.Next()
		ce := e.Value.(*cacheEnt)
		if ce.key.part == part {
			c.ll.Remove(e)
			delete(c.m, ce.key)
			c.used -= ce.size
		}
		e = n
	}
}

// ---- reading a part file ----

type secInfo struct {
	off, clen, rawLen uint64
	crc               uint32
}

// part is an open immutable column file.
type part struct {
	id      uint64
	site    string
	day     int64
	rows    int
	minTS   int64
	maxTS   int64
	version uint32
	f       File
	path    string
	dataOff int64
	size    int64
	secs    map[string]secInfo
	v3      *partV3 // set for version >= 3; secs is then nil
	cache   *colCache
	mu      sync.Mutex // single-flight for column decoding
	refs    refCount
}

// parsePartHeader validates the prefix and header of a part file image.
func parsePartHeader(b []byte, fileSize int64) (*part, error) {
	if len(b) < prefixSize || string(b[:8]) != partMagic {
		return nil, fmt.Errorf("%w: bad magic", ErrPartCorrupt)
	}
	p := &part{version: binary.LittleEndian.Uint32(b[8:])}
	hl := binary.LittleEndian.Uint32(b[12:])
	if hl > maxHeader || int(hl) > len(b)-prefixSize {
		return nil, fmt.Errorf("%w: bad header length", ErrPartCorrupt)
	}
	h := b[prefixSize : prefixSize+int(hl)]
	if crc32.Checksum(h, castagnoli) != binary.LittleEndian.Uint32(b[16:]) {
		return nil, fmt.Errorf("%w: bad header crc", ErrPartCorrupt)
	}
	if p.version == 0 || p.version > PartVersion {
		return nil, fmt.Errorf("%w: unknown part version %d", ErrPartCorrupt, p.version)
	}
	bad := fmt.Errorf("%w: bad header", ErrPartCorrupt)
	var err error
	if p.version >= 3 {
		if err := parseHeaderV3(p, h, int64(prefixSize+hl), fileSize); err != nil {
			return nil, err
		}
		return p, nil
	}
	if p.site, h, err = readStr(h); err != nil {
		return nil, bad
	}
	var k int
	if p.day, k = binary.Varint(h); k <= 0 {
		return nil, bad
	}
	h = h[k:]
	rows, k := binary.Uvarint(h)
	if k <= 0 || rows > 1<<31 {
		return nil, bad
	}
	h = h[k:]
	p.rows = int(rows)
	if p.minTS, k = binary.Varint(h); k <= 0 {
		return nil, bad
	}
	h = h[k:]
	if p.maxTS, k = binary.Varint(h); k <= 0 {
		return nil, bad
	}
	h = h[k:]
	ns, k := binary.Uvarint(h)
	if k <= 0 || ns > 4096 {
		return nil, bad
	}
	h = h[k:]
	p.secs = make(map[string]secInfo, ns)
	p.dataOff = int64(prefixSize + hl)
	p.size = fileSize
	for i := 0; i < int(ns); i++ {
		var name string
		if name, h, err = readStr(h); err != nil {
			return nil, bad
		}
		var si secInfo
		if si.off, k = binary.Uvarint(h); k <= 0 {
			return nil, bad
		}
		h = h[k:]
		if si.clen, k = binary.Uvarint(h); k <= 0 {
			return nil, bad
		}
		h = h[k:]
		if si.rawLen, k = binary.Uvarint(h); k <= 0 {
			return nil, bad
		}
		h = h[k:]
		if len(h) < 4 {
			return nil, bad
		}
		si.crc = binary.LittleEndian.Uint32(h)
		h = h[4:]
		if si.off > uint64(fileSize) || si.clen > uint64(fileSize) || uint64(p.dataOff)+si.off+si.clen > uint64(fileSize) {
			return nil, fmt.Errorf("%w: section %s outside file", ErrPartCorrupt, name)
		}
		if si.rawLen > maxSectionRaw {
			return nil, fmt.Errorf("%w: section %s too large", ErrPartCorrupt, name)
		}
		p.secs[name] = si
	}
	if len(h) != 0 {
		return nil, bad
	}
	return p, nil
}

const maxSectionRaw = 1 << 32

func openPart(fs FS, path string, id uint64, cache *colCache) (*part, error) {
	f, err := fs.Open(path)
	if err != nil {
		return nil, err
	}
	size, err := f.Size()
	if err != nil {
		f.Close()
		return nil, err
	}
	if size < prefixSize {
		f.Close()
		return nil, fmt.Errorf("%w: %s: truncated", ErrPartCorrupt, path)
	}
	pre := make([]byte, prefixSize)
	if _, err := f.ReadAt(pre, 0); err != nil {
		f.Close()
		return nil, err
	}
	hl := binary.LittleEndian.Uint32(pre[12:])
	if hl > maxHeader || int64(hl)+prefixSize > size {
		f.Close()
		return nil, fmt.Errorf("%w: %s: bad header length", ErrPartCorrupt, path)
	}
	buf := make([]byte, prefixSize+int(hl))
	if _, err := f.ReadAt(buf, 0); err != nil {
		f.Close()
		return nil, err
	}
	p, err := parsePartHeader(buf, size)
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	p.id, p.f, p.path, p.cache = id, f, path, cache
	return p, nil
}

func (p *part) ID() uint64 { return p.id }
func (p *part) Day() int64 { return p.day }
func (p *part) Rows() int  { return p.rows }

// raw reads, checks and decompresses a section. ok=false means the section does not exist.
func (p *part) raw(name string) ([]byte, bool, error) {
	si, ok := p.secs[name]
	if !ok {
		return nil, false, nil
	}
	buf := make([]byte, si.clen)
	if si.clen > 0 {
		if _, err := p.f.ReadAt(buf, p.dataOff+int64(si.off)); err != nil {
			return nil, true, fmt.Errorf("%s: section %s: %w", p.path, name, err)
		}
	}
	if crc32.Checksum(buf, castagnoli) != si.crc {
		return nil, true, fmt.Errorf("%w: %s: section %s: crc mismatch", ErrPartCorrupt, p.path, name)
	}
	d := zstdDecPool.Get().(*zstd.Decoder)
	defer zstdDecPool.Put(d)
	out, err := d.DecodeAll(buf, make([]byte, 0, min(si.rawLen, 1<<30)))
	if err != nil {
		return nil, true, fmt.Errorf("%w: %s: section %s: %v", ErrPartCorrupt, p.path, name, err)
	}
	if uint64(len(out)) != si.rawLen {
		return nil, true, fmt.Errorf("%w: %s: section %s: raw length mismatch", ErrPartCorrupt, p.path, name)
	}
	return out, true, nil
}

// col returns a decoded, cached value for a cache name.
func (p *part) col(name string, decode func() (any, int, error)) (any, error) {
	k := cacheKey{p.id, name}
	if v, ok := p.cache.get(k); ok {
		return v, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if v, ok := p.cache.get(k); ok {
		return v, nil
	}
	v, size, err := decode()
	if err != nil {
		return nil, fmt.Errorf("%w: %s: column %s: %v", ErrPartCorrupt, p.path, name, err)
	}
	p.cache.put(k, v, size)
	return v, nil
}

func (p *part) must(name string) ([]byte, error) {
	b, ok, err := p.raw(name)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("%w: %s: section %s missing", ErrPartCorrupt, p.path, name)
	}
	return b, nil
}

func (p *part) TS() ([]int64, error) {
	if p.v3 != nil {
		return p.tsV3()
	}
	v, err := p.col("ts", func() (any, int, error) {
		b, err := p.must("ts")
		if err != nil {
			return nil, 0, err
		}
		ts, err := decDelta(b, p.rows)
		if err != nil {
			return nil, 0, err
		}
		for _, t := range ts {
			if DayOf(t) != p.day {
				return nil, 0, errors.New("timestamp outside the part's day")
			}
		}
		return ts, 8 * len(ts), nil
	})
	if err != nil {
		return nil, err
	}
	return v.([]int64), nil
}

func (p *part) Typ() ([]uint8, error) {
	if p.v3 != nil {
		return p.typV3()
	}
	v, err := p.col("typ", func() (any, int, error) {
		b, err := p.must("typ")
		if err != nil {
			return nil, 0, err
		}
		if len(b) != p.rows {
			return nil, 0, errors.New("bad type column")
		}
		for _, t := range b {
			if t > TypeCustom {
				return nil, 0, errors.New("bad event type")
			}
		}
		return b, len(b), nil
	})
	if err != nil {
		return nil, err
	}
	return v.([]uint8), nil
}

func (p *part) Frags() (*fragTable, error) {
	if p.v3 != nil {
		return p.fragsV3()
	}
	_, pathDict, err := p.dimDict(DimPath)
	if err != nil {
		return nil, err
	}
	v, err := p.col("frags", func() (any, int, error) {
		rawUsers, err := p.must("users")
		if err != nil {
			return nil, 0, err
		}
		users, err := decUUIDs(rawUsers)
		if err != nil {
			return nil, 0, err
		}
		rowsB, err := p.must("f.rows")
		if err != nil {
			return nil, 0, err
		}
		if len(rowsB) < 4 || len(rowsB)%4 != 0 {
			return nil, 0, errors.New("bad fragment rows")
		}
		nf := len(rowsB)/4 - 1
		t := &fragTable{users: users}
		if t.rows, err = decU32s(rowsB, nf+1); err != nil {
			return nil, 0, err
		}
		dec32 := func(name string, dst *[]uint32) error {
			b, err := p.must(name)
			if err != nil {
				return err
			}
			*dst, err = decU32s(b, nf)
			return err
		}
		dec64 := func(name string, dst *[]int64) error {
			b, err := p.must(name)
			if err != nil {
				return err
			}
			*dst, err = decDelta(b, nf)
			return err
		}
		if err := dec32("f.user", &t.user); err != nil {
			return nil, 0, err
		}
		if err := dec32("f.pv", &t.pv); err != nil {
			return nil, 0, err
		}
		if err := dec32("f.entry", &t.entry); err != nil {
			return nil, 0, err
		}
		if err := dec32("f.exit", &t.exit); err != nil {
			return nil, 0, err
		}
		if err := dec64("f.first", &t.first); err != nil {
			return nil, 0, err
		}
		if err := dec64("f.last", &t.last); err != nil {
			return nil, 0, err
		}
		if t.rows[0] != 0 || int(t.rows[nf]) != p.rows {
			return nil, 0, errors.New("fragment rows do not cover the part")
		}
		for f := 0; f < nf; f++ {
			if t.rows[f] >= t.rows[f+1] {
				return nil, 0, errors.New("fragment rows not ascending")
			}
			if int(t.user[f]) >= len(users) || (f > 0 && t.user[f] < t.user[f-1]) {
				return nil, 0, errors.New("bad fragment user")
			}
			if t.first[f] > t.last[f] || t.pv[f] > t.rows[f+1]-t.rows[f] {
				return nil, 0, errors.New("bad fragment metrics")
			}
			if int(t.entry[f]) >= len(pathDict) || int(t.exit[f]) >= len(pathDict) {
				return nil, 0, errors.New("bad fragment entry or exit")
			}
		}
		return t, 56*nf + 16*len(users), nil
	})
	if err != nil {
		return nil, err
	}
	return v.(*fragTable), nil
}

// dimDict returns codes=nil and the dictionary of a dimension.
func (p *part) dimDict(i int) ([]uint32, []string, error) {
	name := "d." + DimNames[i] + ".dict"
	v, err := p.col(name, func() (any, int, error) {
		b, ok, err := p.raw(name)
		if err != nil {
			return nil, 0, err
		}
		if !ok { // written before this dimension existed
			return []string{""}, 32, nil
		}
		d, err := decDict(b)
		if err != nil {
			return nil, 0, err
		}
		size := 16 * len(d)
		for _, s := range d {
			size += len(s)
		}
		return d, size, nil
	})
	if err != nil {
		return nil, nil, err
	}
	return nil, v.([]string), nil
}

func (p *part) Dim(i int) ([]uint32, []string, error) {
	if p.v3 != nil {
		return p.dimV3(i)
	}
	_, dict, err := p.dimDict(i)
	if err != nil {
		return nil, nil, err
	}
	name := "d." + DimNames[i] + ".codes"
	v, err := p.col(name, func() (any, int, error) {
		b, ok, err := p.raw(name)
		if err != nil {
			return nil, 0, err
		}
		if !ok {
			return make([]uint32, p.rows), 4 * p.rows, nil
		}
		c, err := decCodes(b, p.rows, len(dict))
		if err != nil {
			return nil, 0, err
		}
		return c, 4 * len(c), nil
	})
	if err != nil {
		return nil, nil, err
	}
	return v.([]uint32), dict, nil
}

func (p *part) Stable() ([]uint32, []UUID, error) {
	if p.v3 != nil {
		return p.stableV3()
	}
	dv, err := p.col("stable.dict", func() (any, int, error) {
		b, ok, err := p.raw("stable.dict")
		if err != nil {
			return nil, 0, err
		}
		if !ok { // version 1 parts: no stable ids
			return []UUID{{}}, 16, nil
		}
		d, err := decUUIDs(b)
		if err != nil {
			return nil, 0, err
		}
		if len(d) == 0 || d[0] != (UUID{}) {
			return nil, 0, errors.New("stable dictionary must start with the zero id")
		}
		return d, 16 * len(d), nil
	})
	if err != nil {
		return nil, nil, err
	}
	dict := dv.([]UUID)
	cv, err := p.col("stable.codes", func() (any, int, error) {
		b, ok, err := p.raw("stable.codes")
		if err != nil {
			return nil, 0, err
		}
		if !ok {
			return make([]uint32, p.rows), 4 * p.rows, nil
		}
		c, err := decCodes(b, p.rows, len(dict))
		if err != nil {
			return nil, 0, err
		}
		return c, 4 * len(c), nil
	})
	if err != nil {
		return nil, nil, err
	}
	return cv.([]uint32), dict, nil
}
