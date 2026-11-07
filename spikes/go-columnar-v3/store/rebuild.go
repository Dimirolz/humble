package store

import (
	"encoding/binary"
	"fmt"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"unicode/utf8"
)

// Rebuild with memory bounded by a day. One pass over the log routes every event's encoded frame to
// its (site, UTC day): frames are buffered and, past a byte budget, the largest buffers are appended
// to spill files in <dir>/tmp. Then each day is read back, folded into a memDay and written as a
// part, and its memory is gone before the next one starts. Order within a day stays LSN order, so
// the parts are byte-identical to what compaction produces. Spill files are not durable: a crash
// leaves garbage that Open removes, and the rebuild starts over.

// RebuildBufferBytes bounds the frames buffered in memory across all days during the routing pass.
var RebuildBufferBytes = 32 << 20

// RebuildInflightBytes bounds the encoded bytes of the days being turned into parts at one time; a
// day larger than this runs alone. It limits rebuild memory at the price of parallelism.
var RebuildInflightBytes = 64 << 20

func (s *Store) tmpDir() string { return filepath.Join(s.dir, "tmp") }

type routedDay struct {
	key     siteDay
	buf     []byte // frames [len u32][payload]
	spilled int64  // bytes in the spill file
	path    string
}

type dayRouter struct {
	fs     FS
	dir    string
	prefix string
	used   int
	days   map[siteDay]*routedDay
	tombs  []Tombstone
	sites  map[string]string
}

var routerIDs atomic.Uint64

func newDayRouter(fs FS, tmp string) (*dayRouter, error) {
	if err := fs.MkdirAll(tmp); err != nil {
		return nil, err
	}
	return &dayRouter{fs: fs, dir: tmp, prefix: strconv.FormatUint(routerIDs.Add(1), 10) + "-", days: map[siteDay]*routedDay{}, sites: map[string]string{}}, nil
}

func (rt *dayRouter) site(b []byte) string {
	if s, ok := rt.sites[string(b)]; ok {
		return s
	}
	s := string(b)
	rt.sites[s] = s
	return s
}

// add routes one event frame.
func (rt *dayRouter) add(site string, ts int64, payload []byte) error {
	k := siteDay{site, DayOf(ts)}
	d := rt.days[k]
	if d == nil {
		d = &routedDay{key: k}
		rt.days[k] = d
	}
	d.buf = binary.LittleEndian.AppendUint32(d.buf, uint32(len(payload)))
	d.buf = append(d.buf, payload...)
	rt.used += 4 + len(payload)
	if rt.used > RebuildBufferBytes {
		return rt.spill()
	}
	return nil
}

// spill writes out the largest buffers until half the budget is free.
func (rt *dayRouter) spill() error {
	ds := make([]*routedDay, 0, len(rt.days))
	for _, d := range rt.days {
		if len(d.buf) > 0 {
			ds = append(ds, d)
		}
	}
	sort.Slice(ds, func(i, j int) bool { return len(ds[i].buf) > len(ds[j].buf) })
	for _, d := range ds {
		if rt.used <= RebuildBufferBytes/2 {
			break
		}
		if err := rt.spillDay(d); err != nil {
			return err
		}
		rt.used -= len(d.buf)
		d.buf = nil
	}
	return nil
}

func (rt *dayRouter) spillDay(d *routedDay) error {
	var f File
	var err error
	if d.path == "" {
		d.path = filepath.Join(rt.dir, fmt.Sprintf("%s%s-%d.spill", rt.prefix, hexSite(d.key.site), d.key.day))
		f, err = rt.fs.Create(d.path)
	} else {
		f, err = rt.fs.OpenAppend(d.path)
	}
	if err != nil {
		return err
	}
	if _, err := f.Write(d.buf); err != nil {
		f.Close()
		return err
	}
	d.spilled += int64(len(d.buf))
	failpoint("rebuild-spill")
	return f.Close()
}

func (rt *dayRouter) cleanup() {
	for _, d := range rt.days {
		if d.path != "" {
			rt.fs.Remove(d.path)
			d.path = ""
		}
	}
}

// load folds one day into a memDay, applying the tombstones. nil if nothing survives.
func (rt *dayRouter) load(d *routedDay) (*memDay, error) {
	var head []byte
	if d.path != "" {
		var err error
		if head, err = rt.fs.ReadFile(d.path); err != nil {
			return nil, err
		}
		if int64(len(head)) != d.spilled {
			return nil, fmt.Errorf("%w: spill file of day %d is %d bytes, expected %d", ErrCorrupt, d.key.day, len(head), d.spilled)
		}
	}
	m := newMemDay(d.key.site, d.key.day)
	dead := func(lsn uint64, ts int64) bool {
		for _, t := range rt.tombs {
			if lsn < t.LSN && t.Covers(d.key.site, ts) {
				return true
			}
		}
		return false
	}
	for _, chunk := range [2][]byte{head, d.buf} {
		for len(chunk) > 0 {
			if len(chunk) < 4 {
				return nil, fmt.Errorf("%w: bad spill frame", ErrCorrupt)
			}
			n := int(binary.LittleEndian.Uint32(chunk))
			if n > len(chunk)-4 {
				return nil, fmt.Errorf("%w: bad spill frame", ErrCorrupt)
			}
			if err := m.addPayload(chunk[4:4+n], d.key.site, dead); err != nil {
				return nil, fmt.Errorf("%w: event frame: %v", ErrCorrupt, err)
			}
			chunk = chunk[4+n:]
		}
	}
	if len(m.ts) == 0 {
		return nil, nil
	}
	return m, nil
}

// sorted returns the routed days in a fixed order.
func (rt *dayRouter) sorted() []*routedDay {
	out := make([]*routedDay, 0, len(rt.days))
	for _, d := range rt.days {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i].key, out[j].key
		return a.site < b.site || (a.site == b.site && a.day < b.day)
	})
	return out
}

// eachDay runs fn over all days, in parallel while the days in flight stay within the budget.
func (rt *dayRouter) eachDay(fn func(d *routedDay, m *memDay) error) error {
	days := rt.sorted()
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	inflight := int64(0)
	var firstErr error
	var wg sync.WaitGroup
	running := 0
	for _, d := range days {
		sz := d.spilled + int64(len(d.buf))
		mu.Lock()
		for firstErr == nil && running > 0 && (running >= 4 || inflight+sz > int64(RebuildInflightBytes)) {
			cond.Wait()
		}
		if firstErr != nil {
			mu.Unlock()
			break
		}
		running++
		inflight += sz
		mu.Unlock()
		wg.Add(1)
		go func(d *routedDay, sz int64) {
			defer wg.Done()
			m, err := rt.load(d)
			if err == nil && m != nil {
				err = fn(d, m)
			}
			d.buf = nil
			if d.path != "" {
				rt.fs.Remove(d.path)
				d.path = ""
			}
			mu.Lock()
			running--
			inflight -= sz
			if err != nil && firstErr == nil {
				firstErr = err
			}
			cond.Broadcast()
			mu.Unlock()
		}(d, sz)
	}
	wg.Wait()
	return firstErr
}

// routeLog is the first pass: it checks every frame and routes events without materializing them.
func routeLog(fs FS, logDir, tmp string, upTo uint64) (*dayRouter, error) {
	rt, err := newDayRouter(fs, tmp)
	if err != nil {
		return nil, err
	}
	err = scanLogFrames(fs, logDir, upTo, func(r *record, payload []byte) error {
		switch r.kind {
		case kindEvent:
			return rt.add(rt.site(r.siteBytes), r.ev.TS, payload)
		case kindTomb:
			rt.tombs = append(rt.tombs, r.tomb)
		}
		return nil
	})
	if err != nil {
		rt.cleanup()
		return nil, err
	}
	return rt, nil
}

// peekRecord parses what routing needs: kind and LSN, and for events site and timestamp. The rest of
// an event is decoded when its day is built, where a malformed frame is an error.
func peekRecord(p []byte, r *record) error {
	if len(p) < 2 {
		return errDecode
	}
	r.kind = p[0]
	b := p[1:]
	lsn, k := binary.Uvarint(b)
	if k <= 0 {
		return errDecode
	}
	r.lsn = lsn
	b = b[k:]
	switch r.kind {
	case kindSeal:
		if len(b) != 0 {
			return errDecode
		}
	case kindMark:
		if _, err := decodeRecord(p); err != nil {
			return err
		}
	case kindTomb:
		full, err := decodeRecord(p)
		if err != nil {
			return err
		}
		r.tomb = full.tomb
	case kindEvent:
		n, k := binary.Uvarint(b)
		if k <= 0 || n > uint64(len(b)-k) {
			return errDecode
		}
		r.siteBytes = b[k : k+int(n)]
		b = b[k+int(n):]
		if len(b) < 2 {
			return errDecode
		}
		ts, k := binary.Varint(b[1:])
		if k <= 0 || ts < minTS || ts >= maxTS {
			return errDecode
		}
		r.ev.TS = ts
	default:
		return errDecode
	}
	return nil
}

// addPayload appends one encoded event without allocating its strings: only strings new to this day
// are copied and validated (the same bytes need checking once). site is the day's site.
func (m *memDay) addPayload(p []byte, site string, dead func(lsn uint64, ts int64) bool) error {
	if len(p) < 2 || p[0] != kindEvent {
		return errDecode
	}
	b := p[1:]
	lsn, k := binary.Uvarint(b)
	if k <= 0 {
		return errDecode
	}
	b = b[k:]
	n, k := binary.Uvarint(b)
	if k <= 0 || n > uint64(len(b)-k) || string(b[k:k+int(n)]) != site {
		return errDecode
	}
	b = b[k+int(n):]
	if len(b) < 1 {
		return errDecode
	}
	typ := b[0]
	if typ > TypeCustom {
		return errDecode
	}
	b = b[1:]
	ts, k := binary.Varint(b)
	if k <= 0 || ts < minTS || ts >= maxTS || DayOf(ts) != m.day {
		return errDecode
	}
	b = b[k:]
	if dead(lsn, ts) {
		return nil
	}
	if len(b) < 17 || b[16] > 1 {
		return errDecode
	}
	var user, stable UUID
	copy(user[:], b[:16])
	has := b[16]
	b = b[17:]
	if has == 1 {
		if len(b) < 16 {
			return errDecode
		}
		copy(stable[:], b[:16])
		b = b[16:]
	}
	nd, k := binary.Uvarint(b)
	if k <= 0 || nd > 1024 {
		return errDecode
	}
	b = b[k:]
	row := len(m.ts)
	for i := 0; i < int(nd); i++ {
		l, k := binary.Uvarint(b)
		if k <= 0 || l > uint64(len(b)-k) {
			m.truncate(row)
			return errDecode
		}
		sb := b[k : k+int(l)]
		b = b[k+int(l):]
		if i >= NumDims { // a record from a newer writer: unknown dimensions are ignored
			continue
		}
		code := uint32(0)
		if len(sb) > 0 {
			c, ok := m.idx[i][string(sb)]
			if !ok {
				if len(sb) > maxStr || !utf8.Valid(sb) || slices.Contains(sb, 0) {
					m.truncate(row)
					return errDecode
				}
				s := string(sb)
				c = uint32(len(m.strs[i]))
				m.idx[i][s] = c
				m.strs[i] = append(m.strs[i], s)
			}
			code = c
		}
		m.cols[i] = append(m.cols[i], code)
	}
	if len(b) != 0 {
		m.truncate(row)
		return errDecode
	}
	for i := int(min(nd, uint64(NumDims))); i < NumDims; i++ {
		m.cols[i] = append(m.cols[i], 0)
	}
	m.lsn = append(m.lsn, lsn)
	m.ts = append(m.ts, ts)
	m.typ = append(m.typ, typ)
	m.user = append(m.user, user)
	m.stable = append(m.stable, stable)
	return nil
}

func (m *memDay) truncate(row int) {
	for i := range m.cols {
		if len(m.cols[i]) > row {
			m.cols[i] = m.cols[i][:row]
		}
	}
}
