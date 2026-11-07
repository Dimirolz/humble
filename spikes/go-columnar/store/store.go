// Package store is a deliberately naive, pure-Go columnar store for humble-shaped
// data. One immutable file per (table, site, UTC day), rows sorted by timestamp,
// strings dictionary-encoded through global append-only dictionaries, each column
// compressed with zstd and decoded lazily into memory on first use.
//
// Not implemented, on purpose: WAL (rows are durable only after Flush), in-place
// updates (sessions must be appended closed), eviction, retention, checksums,
// multi-process access, SQL.
package store

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar/gen"
	"github.com/klauspost/compress/zstd"
)

type kind uint8

const (
	kTime kind = iota // int64 microseconds, delta + varint
	kU16
	kU32
)

// col describes a column. dict is the dictionary name; "" means a raw number.
type col struct {
	name string
	kind kind
	dict string
}

type table struct {
	name string
	cols []col // cols[0] is the sort-key timestamp
	idx  map[string]int
}

func newTable(name string, cols ...col) *table {
	t := &table{name: name, cols: cols, idx: map[string]int{}}
	for i, c := range cols {
		t.idx[c.name] = i
	}
	return t
}

const (
	dictUser    = "@user"
	dictSession = "@session"
)

var (
	events = newTable("events",
		col{"timestamp", kTime, ""}, col{"event_type", kU16, "event_type"},
		col{"user_id", kU32, dictUser}, col{"session_id", kU32, dictSession},
		col{"pathname", kU32, "path"}, col{"hostname", kU16, "hostname"},
		col{"country", kU16, "country"}, col{"city", kU16, "city"},
		col{"referrer_hostname", kU32, "ref_host"}, col{"referrer_pathname", kU32, "ref_path"},
		col{"os", kU16, "os"}, col{"os_version", kU16, "os_version"},
		col{"browser", kU16, "browser"}, col{"browser_version", kU16, "browser_version"},
		col{"screen_type", kU16, "screen_type"}, col{"properties", kU32, "properties"},
		col{"utm_medium", kU16, "utm_medium"}, col{"utm_source", kU16, "utm_source"},
		col{"utm_campaign", kU32, "utm_campaign"}, col{"utm_content", kU32, "utm_content"}, col{"utm_term", kU32, "utm_term"})
	sessions = newTable("sessions",
		col{"start", kTime, ""}, col{"session_id", kU32, dictSession}, col{"user_id", kU32, dictUser},
		col{"duration", kU32, ""}, col{"pageviews", kU32, ""}, col{"is_bounce", kU16, ""},
		col{"hostname", kU16, "hostname"}, col{"entry_page", kU32, "path"}, col{"exit_page", kU32, "path"},
		col{"country", kU16, "country"}, col{"city", kU16, "city"}, col{"screen_type", kU16, "screen_type"},
		col{"utm_medium", kU16, "utm_medium"}, col{"utm_source", kU16, "utm_source"},
		col{"utm_campaign", kU32, "utm_campaign"}, col{"utm_content", kU32, "utm_content"}, col{"utm_term", kU32, "utm_term"},
		col{"os", kU16, "os"}, col{"os_version", kU16, "os_version"}, col{"browser", kU16, "browser"}, col{"browser_version", kU16, "browser_version"})
)

var (
	zenc, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
	zdec, _ = zstd.NewReader(nil)
)

// Dictionaries -------------------------------------------------------------

type dict struct {
	id     uint64
	vals   []string
	codes  map[string]uint32
	unsync int // vals[len-unsync:] not yet in the log
}

func (d *dict) code(v string) uint32 {
	c, ok := d.codes[v]
	if !ok {
		c = uint32(len(d.vals))
		d.vals = append(d.vals, v)
		d.codes[v] = c
		d.unsync++
	}
	return c
}

// uuidDict assigns dense codes to UUIDs. Queries only need its size (bitset and
// join arrays), so the map is built only once a writer needs it.
type uuidDict struct {
	path   string
	n      int
	codes  map[gen.UUID]uint32
	unsync []gen.UUID
}

func (d *uuidDict) load() error {
	if d.codes != nil {
		return nil
	}
	d.codes = make(map[gen.UUID]uint32, d.n)
	b, err := os.ReadFile(d.path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for i := 0; i < d.n; i++ {
		d.codes[gen.UUID(b[i*16:])] = uint32(i)
	}
	return nil
}

func (d *uuidDict) code(u gen.UUID) uint32 {
	c, ok := d.codes[u]
	if !ok {
		c = uint32(d.n)
		d.n++
		d.codes[u] = c
		d.unsync = append(d.unsync, u)
	}
	return c
}

func (d *uuidDict) flush() error {
	if len(d.unsync) == 0 {
		return nil
	}
	buf := make([]byte, 0, len(d.unsync)*16)
	for _, u := range d.unsync {
		buf = append(buf, u[:]...)
	}
	if err := appendSync(d.path, buf); err != nil {
		return err
	}
	d.unsync = d.unsync[:0]
	return nil
}

func appendSync(path string, b []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(b); err != nil {
		return err
	}
	return f.Sync()
}

// Partitions -----------------------------------------------------------------

type colData struct {
	ts  []int64
	u16 []uint16
	u32 []uint32
}

type colRef struct {
	off uint64
	len uint32
}

// part is one immutable file. The fd is held open so in-flight queries survive a
// merge that replaces the file.
type part struct {
	t    *table
	day  int64 // days since epoch
	n    int
	f    *os.File
	dir  []colRef
	mu   sync.Mutex
	data []*colData
}

const magic = "HCOL1\n"

func headerSize(ncols int) int { return len(magic) + 8 + ncols*12 }

func openPart(t *table, path string, day int64) (*part, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	h := make([]byte, headerSize(len(t.cols)))
	if _, err := io.ReadFull(f, h); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if string(h[:len(magic)]) != magic {
		return nil, fmt.Errorf("%s: bad magic", path)
	}
	h = h[len(magic):]
	p := &part{t: t, day: day, f: f, n: int(binary.LittleEndian.Uint64(h)), dir: make([]colRef, len(t.cols)), data: make([]*colData, len(t.cols))}
	h = h[8:]
	for i := range p.dir {
		p.dir[i] = colRef{binary.LittleEndian.Uint64(h[i*12:]), binary.LittleEndian.Uint32(h[i*12+8:])}
	}
	return p, nil
}

func (p *part) col(i int) *colData {
	p.mu.Lock()
	defer p.mu.Unlock()
	if d := p.data[i]; d != nil {
		return d
	}
	raw := make([]byte, p.dir[i].len)
	if _, err := p.f.ReadAt(raw, int64(p.dir[i].off)); err != nil {
		panic(err)
	}
	b, err := zdec.DecodeAll(raw, nil)
	if err != nil {
		panic(err)
	}
	d := &colData{}
	switch p.t.cols[i].kind {
	case kTime:
		d.ts = make([]int64, p.n)
		var prev int64
		for j := range d.ts {
			v, k := binary.Uvarint(b)
			b = b[k:]
			prev += int64(v)
			d.ts[j] = prev
		}
	case kU16:
		d.u16 = make([]uint16, p.n)
		for j := range d.u16 {
			d.u16[j] = binary.LittleEndian.Uint16(b[j*2:])
		}
	case kU32:
		d.u32 = make([]uint32, p.n)
		for j := range d.u32 {
			d.u32[j] = binary.LittleEndian.Uint32(b[j*4:])
		}
	}
	p.data[i] = d
	return d
}

// buffered holds rows not yet flushed, with every code widened to uint32.
type buffered struct {
	ts   []int64
	vals [][]uint32 // per column; nil for the timestamp
}

func newBuffered(t *table) *buffered {
	b := &buffered{vals: make([][]uint32, len(t.cols))}
	return b
}

func writePart(t *table, path string, b *buffered) error {
	n := len(b.ts)
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(i, j int) bool { return b.ts[order[i]] < b.ts[order[j]] })

	tmp := path + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	head := make([]byte, headerSize(len(t.cols)))
	copy(head, magic)
	binary.LittleEndian.PutUint64(head[len(magic):], uint64(n))
	if _, err := w.Write(head); err != nil {
		return err
	}
	off := uint64(len(head))
	dirOff := len(magic) + 8
	var raw, comp []byte
	for i, c := range t.cols {
		raw = raw[:0]
		switch c.kind {
		case kTime:
			var prev int64
			for _, o := range order {
				raw = binary.AppendUvarint(raw, uint64(b.ts[o]-prev))
				prev = b.ts[o]
			}
		case kU16:
			for _, o := range order {
				v := b.vals[i][o]
				if v > 0xffff {
					return fmt.Errorf("column %s overflows uint16", c.name)
				}
				raw = binary.LittleEndian.AppendUint16(raw, uint16(v))
			}
		case kU32:
			for _, o := range order {
				raw = binary.LittleEndian.AppendUint32(raw, b.vals[i][o])
			}
		}
		comp = zenc.EncodeAll(raw, comp[:0])
		if _, err := w.Write(comp); err != nil {
			return err
		}
		binary.LittleEndian.PutUint64(head[dirOff+i*12:], off)
		binary.LittleEndian.PutUint32(head[dirOff+i*12+8:], uint32(len(comp)))
		off += uint64(len(comp))
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if _, err := f.WriteAt(head, 0); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Store ----------------------------------------------------------------------

type partKey struct {
	t    *table
	site string
	day  int64
}

// Store allows one writer and many concurrent readers in a single process.
type Store struct {
	dir   string
	mu    sync.RWMutex
	dicts map[string]*dict
	byID  []*dict
	users *uuidDict
	sess  *uuidDict
	parts map[string]map[*table][]*part // site -> table -> parts by day
	mem   map[partKey]*buffered
	logMu sync.Mutex
}

// Open opens or creates a store. It reads the string dictionaries and part headers.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dir, "parts"), 0o755); err != nil {
		return nil, err
	}
	s := &Store{dir: dir, dicts: map[string]*dict{}, parts: map[string]map[*table][]*part{}, mem: map[partKey]*buffered{}}
	for _, t := range []*table{events, sessions} {
		for _, c := range t.cols {
			if c.dict != "" && c.dict[0] != '@' && s.dicts[c.dict] == nil {
				d := &dict{id: uint64(len(s.byID)), codes: map[string]uint32{}}
				s.dicts[c.dict] = d
				s.byID = append(s.byID, d)
			}
		}
	}
	s.dicts["site"] = &dict{id: uint64(len(s.byID)), codes: map[string]uint32{}}
	s.byID = append(s.byID, s.dicts["site"])
	if err := s.loadDictLog(); err != nil {
		return nil, err
	}
	s.users = &uuidDict{path: filepath.Join(dir, "users.uuid")}
	s.sess = &uuidDict{path: filepath.Join(dir, "sessions.uuid")}
	for _, u := range []*uuidDict{s.users, s.sess} {
		if st, err := os.Stat(u.path); err == nil {
			u.n = int(st.Size() / 16)
		}
	}
	files, err := filepath.Glob(filepath.Join(dir, "parts", "*.col"))
	if err != nil {
		return nil, err
	}
	for _, path := range files {
		// <table>~<site>~<yyyymmdd>.col
		bits := strings.Split(strings.TrimSuffix(filepath.Base(path), ".col"), "~")
		t := events
		if bits[0] == "sessions" {
			t = sessions
		}
		d, err := time.Parse("20060102", bits[2])
		if err != nil {
			return nil, err
		}
		p, err := openPart(t, path, d.Unix()/86400)
		if err != nil {
			return nil, err
		}
		s.setPart(bits[1], p)
	}
	return s, nil
}

func (s *Store) setPart(site string, p *part) {
	if s.parts[site] == nil {
		s.parts[site] = map[*table][]*part{}
	}
	ps := s.parts[site][p.t]
	i := sort.Search(len(ps), func(i int) bool { return ps[i].day >= p.day })
	if i < len(ps) && ps[i].day == p.day {
		// Copy-on-write: readers iterate snapshots.
		ps = append([]*part(nil), ps...)
		ps[i] = p
	} else {
		ps = append(ps[:i:i], append([]*part{p}, ps[i:]...)...)
	}
	s.parts[site][p.t] = ps
}

// The dictionary log is a sequence of (dict id, length, bytes). It is fsynced
// before any part that references new codes, so a torn tail is simply dropped.
func (s *Store) loadDictLog() error {
	b, err := os.ReadFile(filepath.Join(s.dir, "dict.log"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for len(b) > 0 {
		id, n1 := binary.Uvarint(b)
		if n1 <= 0 {
			break
		}
		l, n2 := binary.Uvarint(b[n1:])
		if n2 <= 0 || len(b) < n1+n2+int(l) {
			break
		}
		v := string(b[n1+n2 : n1+n2+int(l)])
		d := s.byID[id]
		d.codes[v] = uint32(len(d.vals))
		d.vals = append(d.vals, v)
		b = b[n1+n2+int(l):]
	}
	return nil
}

func (s *Store) buffer(t *table, site string, ts int64) *buffered {
	k := partKey{t, site, floorDiv(ts, usPerDay)}
	b := s.mem[k]
	if b == nil {
		b = newBuffered(t)
		s.mem[k] = b
	}
	return b
}

// AppendEvents buffers rows; they become visible and durable on Flush.
func (s *Store) AppendEvents(evs []gen.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.users.load(); err != nil {
		return err
	}
	if err := s.sess.load(); err != nil {
		return err
	}
	d := s.dicts
	for i := range evs {
		e := &evs[i]
		ts := e.Timestamp.UnixMicro()
		b := s.buffer(events, e.SiteID, ts)
		d["site"].code(e.SiteID)
		b.ts = append(b.ts, ts)
		for ci, v := range [...]uint32{
			1: d["event_type"].code(e.EventType), 2: s.users.code(e.UserID), 3: s.sess.code(e.SessionID),
			4: d["path"].code(e.Pathname), 5: d["hostname"].code(e.Hostname), 6: d["country"].code(e.Country), 7: d["city"].code(e.City),
			8: d["ref_host"].code(e.ReferrerHostname), 9: d["ref_path"].code(e.ReferrerPathname),
			10: d["os"].code(e.OS), 11: d["os_version"].code(e.OSVersion), 12: d["browser"].code(e.Browser), 13: d["browser_version"].code(e.BrowserVersion),
			14: d["screen_type"].code(e.ScreenType), 15: d["properties"].code(e.Properties),
			16: d["utm_medium"].code(e.UTMMedium), 17: d["utm_source"].code(e.UTMSource), 18: d["utm_campaign"].code(e.UTMCampaign),
			19: d["utm_content"].code(e.UTMContent), 20: d["utm_term"].code(e.UTMTerm),
		} {
			if ci > 0 {
				b.vals[ci] = append(b.vals[ci], v)
			}
		}
	}
	return nil
}

// AppendSessions buffers closed sessions (see package comment: no updates).
func (s *Store) AppendSessions(ss []gen.Session) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.users.load(); err != nil {
		return err
	}
	if err := s.sess.load(); err != nil {
		return err
	}
	d := s.dicts
	for i := range ss {
		e := &ss[i]
		ts := e.Start.UnixMicro()
		b := s.buffer(sessions, e.SiteID, ts)
		d["site"].code(e.SiteID)
		b.ts = append(b.ts, ts)
		var bounce uint32
		if e.IsBounce {
			bounce = 1
		}
		for ci, v := range [...]uint32{
			1: s.sess.code(e.SessionID), 2: s.users.code(e.UserID), 3: e.Duration, 4: e.Pageviews, 5: bounce,
			6: d["hostname"].code(e.Hostname), 7: d["path"].code(e.EntryPage), 8: d["path"].code(e.ExitPage),
			9: d["country"].code(e.Country), 10: d["city"].code(e.City), 11: d["screen_type"].code(e.ScreenType),
			12: d["utm_medium"].code(e.UTMMedium), 13: d["utm_source"].code(e.UTMSource), 14: d["utm_campaign"].code(e.UTMCampaign),
			15: d["utm_content"].code(e.UTMContent), 16: d["utm_term"].code(e.UTMTerm),
			17: d["os"].code(e.OS), 18: d["os_version"].code(e.OSVersion), 19: d["browser"].code(e.Browser), 20: d["browser_version"].code(e.BrowserVersion),
		} {
			if ci > 0 {
				b.vals[ci] = append(b.vals[ci], v)
			}
		}
	}
	return nil
}

func (s *Store) flushDicts() error {
	var log []byte
	for _, d := range s.byID {
		for _, v := range d.vals[len(d.vals)-d.unsync:] {
			log = binary.AppendUvarint(log, d.id)
			log = binary.AppendUvarint(log, uint64(len(v)))
			log = append(log, v...)
		}
		d.unsync = 0
	}
	if len(log) > 0 {
		if err := appendSync(filepath.Join(s.dir, "dict.log"), log); err != nil {
			return err
		}
	}
	if err := s.users.flush(); err != nil {
		return err
	}
	return s.sess.flush()
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// Flush merges buffered rows into their partitions: dictionaries first, then one
// rewritten-and-renamed file per touched (table, site, day). It costs a rewrite of
// each touched day, which is what a real store would avoid with small level-0 files
// and background compaction.
func (s *Store) Flush() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.mem) == 0 {
		return nil
	}
	if err := s.flushDicts(); err != nil {
		return err
	}
	dir := filepath.Join(s.dir, "parts")
	for k, b := range s.mem {
		name := fmt.Sprintf("%s~%s~%s.col", k.t.name, k.site, time.Unix(k.day*86400, 0).UTC().Format("20060102"))
		path := filepath.Join(dir, name)
		if old := s.findPart(k); old != nil {
			merged := old.widen()
			merged.ts = append(merged.ts, b.ts...)
			for i := range merged.vals {
				merged.vals[i] = append(merged.vals[i], b.vals[i]...)
			}
			b = merged
		}
		if err := writePart(k.t, path, b); err != nil {
			return err
		}
		p, err := openPart(k.t, path, k.day)
		if err != nil {
			return err
		}
		s.setPart(k.site, p)
	}
	if err := syncDir(dir); err != nil {
		return err
	}
	s.mem = map[partKey]*buffered{}
	return nil
}

func (s *Store) findPart(k partKey) *part {
	for _, p := range s.parts[k.site][k.t] {
		if p.day == k.day {
			return p
		}
	}
	return nil
}

func (p *part) widen() *buffered {
	b := newBuffered(p.t)
	for i, c := range p.t.cols {
		d := p.col(i)
		switch c.kind {
		case kTime:
			b.ts = append([]int64(nil), d.ts...)
		case kU16:
			b.vals[i] = make([]uint32, p.n)
			for j, v := range d.u16 {
				b.vals[i][j] = uint32(v)
			}
		case kU32:
			b.vals[i] = append([]uint32(nil), d.u32...)
		}
	}
	return b
}

// Close releases nothing that matters: parts are immutable and Flush is the only
// durable point. Buffered rows are flushed.
func (s *Store) Close() error { return s.Flush() }
