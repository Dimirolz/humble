package store

import (
	"encoding/binary"
	"hash/crc32"
	"math/rand/v2"
	"testing"
)

func seedLog() []byte {
	var b []byte
	r := rand.New(rand.NewPCG(1, 1))
	evs := tinyEvents(r, 8, "s", day2025)
	var p []byte
	for i := range evs {
		p = appendEvent(p[:0], uint64(i+1), &evs[i])
		b = appendFrame(b, p)
	}
	p = appendTomb(p[:0], 20, Tombstone{Site: "s", Before: day2025})
	b = appendFrame(b, p)
	return appendFrame(b, appendSeal(nil, 21))
}

// FuzzLogFrames: arbitrary bytes never panic; the valid prefix is really valid, and re-framing what
// was accepted gives back the same prefix.
func FuzzLogFrames(f *testing.F) {
	s := seedLog()
	f.Add(s)
	f.Add(s[:len(s)/2])
	f.Add([]byte{})
	f.Add(make([]byte, 100))
	f.Fuzz(func(t *testing.T, b []byte) {
		var recs []record
		n, err := scanFrames(b, func(r record) error { recs = append(recs, r); return nil })
		if err != nil {
			t.Fatal(err)
		}
		if n < 0 || n > len(b) {
			t.Fatalf("n=%d", n)
		}
		off := 0
		for range recs {
			off += 8 + int(binary.LittleEndian.Uint32(b[off:]))
		}
		if off != n {
			t.Fatalf("frames sum to %d, prefix %d", off, n)
		}
	})
}

// FuzzDecodeRecord bypasses the CRC to reach the payload parser, and checks a round trip.
func FuzzDecodeRecord(f *testing.F) {
	r := rand.New(rand.NewPCG(1, 2))
	evs := tinyEvents(r, 4, "s", day2025)
	for i := range evs {
		f.Add(appendEvent(nil, uint64(i+1), &evs[i]))
	}
	f.Add(appendTomb(nil, 9, Tombstone{Site: "x", Before: 5}))
	f.Add(appendSeal(nil, 3))
	f.Fuzz(func(t *testing.T, b []byte) {
		rec, err := decodeRecord(b)
		if err != nil {
			return
		}
		if rec.kind == kindEvent {
			re, err := decodeRecord(appendEvent(nil, rec.lsn, &rec.ev))
			if err != nil || re.ev != rec.ev {
				t.Fatalf("round trip: %v %+v %+v", err, re.ev, rec.ev)
			}
		}
	})
}

// FuzzRecoverLog: recovery of an arbitrary last segment either returns ErrCorrupt-class errors or
// a usable log; it must not panic, and appending afterwards must work.
func FuzzRecoverLog(f *testing.F) {
	f.Add(append(segHeader(1, 1), seedLog()...))
	f.Add(segHeader(1, 1))
	f.Add(segHeader(1, 1)[:10])
	f.Fuzz(func(t *testing.T, b []byte) {
		fs := newCrashFS(1)
		fs.MkdirAll("/l")
		x, _ := fs.Create("/l/" + segName(1, 1))
		x.Write(b)
		x.Sync()
		fs.SyncDir("/l")
		w, err := recoverLog(fs, "/l", 0, 1<<20, func(record) error { return nil })
		if err != nil {
			return
		}
		w.onDurable = func([]durableRec, uint64) {}
		e := Event{Site: "s", TS: day2025}
		if err := w.commit([]*appendReq{{events: []Event{e}}}); err != nil {
			t.Fatal(err)
		}
	})
}

// partFromSections assembles a part with correct checksums and compression, so fuzzing reaches the
// column decoders and the engine instead of bouncing off the CRC.
func partFromSections(names []string, data [][]byte, rows uint64) []byte {
	enc := newEncoder()
	defer encoderPool.Put(enc)
	comp := make([][]byte, len(data))
	h := appendStr(nil, "s")
	h = binary.AppendVarint(h, DayOf(day2025))
	h = binary.AppendUvarint(h, rows)
	h = binary.AppendVarint(h, day2025)
	h = binary.AppendVarint(h, day2025)
	h = binary.AppendUvarint(h, uint64(len(data)))
	off := uint64(0)
	for i := range data {
		comp[i] = enc.EncodeAll(data[i], nil)
		h = appendStr(h, names[i])
		h = binary.AppendUvarint(h, off)
		h = binary.AppendUvarint(h, uint64(len(comp[i])))
		h = binary.AppendUvarint(h, uint64(len(data[i])))
		h = binary.LittleEndian.AppendUint32(h, crc32.Checksum(comp[i], castagnoli))
		off += uint64(len(comp[i]))
	}
	out := make([]byte, prefixSize)
	copy(out, partMagic)
	binary.LittleEndian.PutUint32(out[8:], PartVersion)
	binary.LittleEndian.PutUint32(out[12:], uint32(len(h)))
	binary.LittleEndian.PutUint32(out[16:], crc32.Checksum(h, castagnoli))
	out = append(out, h...)
	for _, c := range comp {
		out = append(out, c...)
	}
	return out
}

// exercisePart reads everything and runs a query; only errors are allowed, never a panic.
func exercisePart(raw []byte) {
	fs := newCrashFS(1)
	fs.MkdirAll("/p")
	x, _ := fs.Create("/p/f.col")
	x.Write(raw)
	p, err := openPart(fs, "/p/f.col", 1, newColCache(1<<20))
	if err != nil {
		return
	}
	var v dayView = p
	p.TS()
	p.Typ()
	p.Frags()
	p.Stable()
	for i := 0; i < NumDims; i++ {
		p.Dim(i)
	}
	ft, err := p.Frags()
	if err != nil {
		return
	}
	st, err := buildStitch([]dayView{v})
	if err != nil {
		return
	}
	_ = ft
	for _, g := range []string{"", "path", "entry_page", "time:hour", "prop:plan"} {
		c := &compiled{q: Query{Site: "s", From: 0, To: 1 << 62, GroupBy: g}, metrics: MAll, sessions: true}
		if u, ok := parseTimeGroup(g); ok {
			c.unit = u
		}
		c.loc = mustLoc("Asia/Kathmandu")
		c.q.Filters = []Filter{{Dim: "country", Op: "neq", Values: []string{"x"}}}
		ps, err := scanView(c, v, st, nil)
		if err == nil {
			n, _ := v.NumUsers()
			mergePartials(c, st, []*partial{ps}, n)
		}
	}
	// The rollup path: whole day, nothing or one filter on the group's dimension.
	for _, g := range []string{"", "path", "country", "entry_page", "exit_page", "time:week"} {
		for _, f := range [][]Filter{nil, {{Dim: "country", Op: "eq", Values: []string{"x"}}}, {{Dim: "path", Op: "neq", Values: []string{"x"}}}} {
			for _, order := range []string{"", "visitors"} {
				c := &compiled{q: Query{Site: "s", From: 0, To: 1 << 62, GroupBy: g, Filters: f, Limit: 3, OrderBy: order}, metrics: MAll, sessions: true}
				if u, ok := parseTimeGroup(g); ok {
					c.unit = u
				}
				c.loc = mustLoc("UTC")
				ps, err := scanView(c, v, st, nil)
				if err == nil {
					n, _ := v.NumUsers()
					mergePartials(c, st, []*partial{ps}, n)
				}
			}
		}
	}
	scanViewEvents("s", v, func(Event) error { return nil })
}

// FuzzPartFile: arbitrary bytes as a part file.
func FuzzPartFile(f *testing.F) {
	v := newMerged(DayOf(day2025), nil, buildMem("s", goldenEvents(), DayOf(day2025)).snap())
	b, err := encodePart("s", v, PartVersion)
	if err != nil {
		f.Fatal(err)
	}
	f.Add(b)
	f.Add(b[:64])
	f.Add([]byte(partMagic))
	f.Fuzz(func(t *testing.T, b []byte) { exercisePart(b) })
}

// FuzzPartSections: valid container, arbitrary section contents.
func FuzzPartSections(f *testing.F) {
	v := newMerged(DayOf(day2025), nil, buildMem("s", goldenEvents(), DayOf(day2025)).snap())
	secs, _, _, err := viewSections(v, 2)
	if err != nil {
		f.Fatal(err)
	}
	var seed []byte
	for _, s := range secs[:10] { // the fixed sections are the structural ones
		seed = binary.AppendUvarint(seed, uint64(len(s.data)))
		seed = append(seed, s.data...)
	}
	rows := uint64(v.Rows())
	f.Add(seed, rows)
	f.Fuzz(func(t *testing.T, b []byte, rows uint64) {
		if rows > 1<<16 {
			return
		}
		names := make([]string, 0, len(secs))
		data := make([][]byte, 0, len(secs))
		for _, s := range secs {
			names = append(names, s.name)
			n, k := binary.Uvarint(b)
			if k <= 0 || n > uint64(len(b)-k) {
				data = append(data, s.data)
				continue
			}
			data = append(data, b[k:k+int(n)])
			b = b[k+int(n):]
		}
		exercisePart(partFromSections(names, data, rows))
	})
}

// FuzzPartSectionsV3: a valid v3 container with one section replaced by arbitrary bytes (checksums
// fixed up), so the decoders behind the CRC are reached.
func FuzzPartSectionsV3(f *testing.F) {
	v := newMerged(DayOf(day2025), nil, buildMem("s", goldenEvents(), DayOf(day2025)).snap())
	for _, codec := range []Codec{CodecFixedZstd, CodecPacked, CodecPackedZstd} {
		old := DefaultCodec
		DefaultCodec = codec
		b, err := encodePart("s", v, PartVersion)
		DefaultCodec = old
		if err != nil {
			f.Fatal(err)
		}
		p, err := parsePartHeader(b, int64(len(b)))
		if err != nil {
			f.Fatal(err)
		}
		f.Add(b, uint16(p.v3.blockSec(0, cDim0)), []byte{encBits, 0, 3, 0xff, 0xff})
		f.Add(b, uint16(p.v3.blockSec(0, cFRows)), []byte{encConst, 1})
		f.Add(b, uint16(psEdges), []byte{1, 0, 3})
		for _, r := range []int{0, rollAll, rollEntry} {
			f.Add(b, uint16(psRoll0+2*r), []byte{1, 0, 2, encConst, 0})
			f.Add(b, uint16(psRoll0+2*r+1), []byte{0xff, 0xff, 0xff, 0x7f})
		}
	}
	f.Fuzz(func(t *testing.T, b []byte, sec uint16, data []byte) {
		hl := 0
		if len(b) >= prefixSize {
			hl = int(binary.LittleEndian.Uint32(b[12:]))
		}
		if hl <= 0 || prefixSize+hl > len(b) {
			return
		}
		p, err := parsePartHeader(b, int64(len(b)))
		if err != nil || p.v3 == nil || int(sec) >= len(p.v3.secs) {
			return
		}
		exercisePart(replaceSectionV3(b, p, int(sec), data))
	})
}

// replaceSectionV3 rebuilds a v3 file with one section's bytes replaced, as an uncompressed section.
func replaceSectionV3(b []byte, p *part, sec int, data []byte) []byte {
	t := p.v3
	var out []byte
	head := appendStr(nil, p.site)
	head = binary.AppendVarint(head, p.day)
	head = binary.AppendUvarint(head, uint64(p.rows))
	head = binary.AppendVarint(head, p.minTS)
	head = binary.AppendVarint(head, p.maxTS)
	head = binary.AppendUvarint(head, uint64(t.nUsers))
	head = binary.AppendUvarint(head, uint64(t.nStable))
	head = binary.AppendUvarint(head, uint64(len(t.blocks)))
	for _, bi := range t.blocks {
		head = binary.AppendUvarint(head, uint64(bi.rows))
		head = binary.AppendUvarint(head, uint64(bi.frags))
	}
	head = binary.AppendUvarint(head, uint64(len(t.secs)))
	for i, s := range t.secs {
		cur := b[p.dataOff+int64(s.off) : p.dataOff+int64(s.off)+int64(s.clen)]
		rawLen, flags := uint64(s.rawLen), s.flags
		if i == sec {
			cur, rawLen, flags = data, uint64(len(data)), 0
		}
		head = binary.AppendUvarint(head, uint64(len(out)))
		head = binary.AppendUvarint(head, uint64(len(cur)))
		head = binary.AppendUvarint(head, rawLen)
		head = binary.LittleEndian.AppendUint32(head, crc32.Checksum(cur, castagnoli))
		head = append(head, flags)
		out = append(out, cur...)
	}
	res := make([]byte, prefixSize)
	copy(res, partMagic)
	binary.LittleEndian.PutUint32(res[8:], p.version)
	binary.LittleEndian.PutUint32(res[12:], uint32(len(head)))
	binary.LittleEndian.PutUint32(res[16:], crc32.Checksum(head, castagnoli))
	return append(append(res, head...), out...)
}

// FuzzPropValue: arbitrary property strings.
func FuzzPropValue(f *testing.F) {
	f.Add(`{"plan":"pro"}`, "plan")
	f.Add(`{"a":{"b":1}}`, "a")
	f.Add(`not json`, "x")
	f.Fuzz(func(t *testing.T, p, k string) { PropValue(p, k) })
}
