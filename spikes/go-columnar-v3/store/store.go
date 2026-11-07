package store

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"fmt"
	"hash/crc32"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	_ "time/tzdata" // a static binary must not depend on the host's zoneinfo
)

type refCount struct{ n atomic.Int64 }

// Options configure a store.
type Options struct {
	FS              FS
	SegmentBytes    int64 // log segment size, default 64 MiB
	CacheBytes      int   // cache of dictionaries (and of v1/v2 columns), default 16 MiB
	AutoCompactRows int   // compact when the tail reaches this many rows; 0 = only explicit
	// ScrubOnOpen checks the whole log's checksums in the background after Open; see ScrubLog.
	ScrubOnOpen bool
	NoCompressLog   bool  // keep sealed segments raw
	NoUpgrade       bool  // do not rebuild older-version parts on open (tests)
}

type siteDay struct {
	site string
	day  int64
}

// snapshot is an immutable set of parts, reference counted so a reader can use files
// compaction already replaced.
type snapshot struct {
	parts map[string]map[int64]*part
	refs  atomic.Int64
	st    *Store
}

func (sn *snapshot) release() {
	if sn.refs.Add(-1) == 0 {
		for _, days := range sn.parts {
			for _, p := range days {
				if p.refs.n.Add(-1) == 0 {
					p.f.Close()
					sn.st.cache.purge(p.id)
				}
			}
		}
	}
}

func (s *Store) newSnapshot(parts map[string]map[int64]*part) *snapshot {
	sn := &snapshot{parts: parts, st: s}
	sn.refs.Store(1)
	for _, days := range parts {
		for _, p := range days {
			p.refs.n.Add(1)
		}
	}
	return sn
}

func cloneParts(in map[string]map[int64]*part) map[string]map[int64]*part {
	out := make(map[string]map[int64]*part, len(in))
	for site, days := range in {
		d := make(map[int64]*part, len(days))
		for k, p := range days {
			d[k] = p
		}
		out[site] = d
	}
	return out
}

// Store is safe for concurrent use.
type Store struct {
	rebuiltOnOpen bool
	scrubErr      atomic.Pointer[error]
	scrubWG       sync.WaitGroup
	dir           string
	fs            FS
	opts          Options
	cache         *colCache
	w             *wal

	compactMu sync.Mutex // serializes everything that changes parts or the manifest

	mu        sync.RWMutex // guards the fields below
	snap      *snapshot
	tail      map[siteDay]*memDay
	tailRows  int
	durable   uint64 // highest LSN applied to the tail
	watermark uint64 // manifest watermark: LSNs <= this are in parts
	gen       uint64
	tombs     []Tombstone
	closed    bool

	viewMu   sync.Mutex
	views    map[siteDay]viewEnt
	stitches map[string]*stitch
	idxMu    sync.Mutex
	userIdx  map[string]*denseIndex
	stblIdx  map[string]*denseIndex

	compacting atomic.Bool
	bgWG       sync.WaitGroup
}

type viewEnt struct {
	base *part
	n    int
	mem  *memDay
	view dayView
}

type manifestPart struct {
	Site string `json:"site"`
	Day  int64  `json:"day"`
	File string `json:"file"` // relative to the parts directory
	Rows int    `json:"rows"`
}

type manifest struct {
	Version     int            `json:"version"`
	PartVersion uint32         `json:"partVersion"`
	Watermark   uint64         `json:"watermark"`
	Gen         uint64         `json:"gen"`
	Parts       []manifestPart `json:"parts"`
	Tombstones  []Tombstone    `json:"tombstones"`
}

const manifestVersion = 1

func (s *Store) logDir() string       { return filepath.Join(s.dir, "log") }
func (s *Store) partsDir() string     { return filepath.Join(s.dir, "parts") }
func (s *Store) manifestPath() string { return filepath.Join(s.dir, "MANIFEST") }

func encodeManifest(m *manifest) []byte {
	sort.Slice(m.Parts, func(i, j int) bool {
		a, b := m.Parts[i], m.Parts[j]
		return a.Site < b.Site || (a.Site == b.Site && a.Day < b.Day)
	})
	b, _ := json.Marshal(m)
	return binary.LittleEndian.AppendUint32(b, crc32.Checksum(b, castagnoli))
}

func decodeManifest(b []byte) (*manifest, error) {
	if len(b) < 4 {
		return nil, errors.New("manifest too short")
	}
	body := b[:len(b)-4]
	if crc32.Checksum(body, castagnoli) != binary.LittleEndian.Uint32(b[len(b)-4:]) {
		return nil, errors.New("manifest crc mismatch")
	}
	var m manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	if m.Version != manifestVersion {
		return nil, fmt.Errorf("unsupported manifest version %d", m.Version)
	}
	return &m, nil
}

// Open recovers the store. Derived state that is missing, damaged or of an unreadable version is
// rebuilt from the log; damage to the log itself is an error (ErrCorrupt).
func Open(dir string, opts Options) (*Store, error) {
	if opts.FS == nil {
		opts.FS = OSFS
	}
	if opts.SegmentBytes == 0 {
		opts.SegmentBytes = 64 << 20
	}
	if opts.CacheBytes == 0 {
		opts.CacheBytes = 16 << 20
	}
	s := &Store{dir: dir, fs: opts.FS, opts: opts, cache: newColCache(opts.CacheBytes),
		tail: map[siteDay]*memDay{}, views: map[siteDay]viewEnt{}, stitches: map[string]*stitch{},
		userIdx: map[string]*denseIndex{}, stblIdx: map[string]*denseIndex{}}
	if err := s.fs.MkdirAll(s.partsDir()); err != nil {
		return nil, err
	}
	if err := s.fs.SyncDir(dir); err != nil {
		return nil, err
	}
	needRebuild := false
	var m *manifest
	raw, err := s.fs.ReadFile(s.manifestPath())
	if err == nil {
		if m, err = decodeManifest(raw); err != nil {
			needRebuild = true // derived state: never trust, never fail on it
			m = nil
		}
	}
	if m == nil {
		m = &manifest{Version: manifestVersion, PartVersion: PartVersion}
		if raw != nil {
			needRebuild = true
		}
	}
	parts := map[string]map[int64]*part{}
	older := false
	for _, mp := range m.Parts {
		p, err := openPart(s.fs, filepath.Join(s.partsDir(), mp.File), viewIDs.Add(1), s.cache)
		if err != nil || p.site != mp.Site || p.day != mp.Day || p.rows != mp.Rows {
			needRebuild = true
			if p != nil {
				p.f.Close()
			}
			continue
		}
		if p.version < PartVersion {
			older = true
		}
		if parts[mp.Site] == nil {
			parts[mp.Site] = map[int64]*part{}
		}
		parts[mp.Site][mp.Day] = p
	}
	if older && !opts.NoUpgrade {
		needRebuild = true
	}
	s.rebuiltOnOpen = needRebuild
	s.watermark, s.gen, s.tombs = m.Watermark, m.Gen, m.Tombstones
	replayFrom := m.Watermark
	if needRebuild {
		// Forget all derived state: rebuild below works from the log alone.
		for _, days := range parts {
			for _, p := range days {
				p.f.Close()
			}
		}
		parts = map[string]map[int64]*part{}
		replayFrom, s.watermark, s.tombs = 0, 0, nil
	}
	s.snap = s.newSnapshot(parts)
	s.clearTmp()
	// A rebuild, or a log with no manifest yet that would not fit a sane tail, goes through the
	// day-at-a-time path instead of the tail.
	streaming := needRebuild
	if m.Parts == nil && m.Watermark == 0 && !streaming {
		if n, err := logBytes(s.fs, s.logDir()); err == nil && n > replayTailBytes {
			streaming = true
		}
	}
	var rt *dayRouter
	if streaming {
		if rt, err = newDayRouter(s.fs, s.tmpDir()); err != nil {
			s.snap.release()
			return nil, err
		}
	}
	changed := false
	w, err := recoverLog(s.fs, s.logDir(), replayFrom, opts.SegmentBytes, func(r record) error {
		s.durable = r.lsn
		if rt != nil {
			switch r.kind {
			case kindEvent:
				return rt.add(r.ev.Site, r.ev.TS, appendEvent(nil, r.lsn, &r.ev))
			case kindTomb:
				rt.tombs = append(rt.tombs, r.tomb)
			}
			return nil
		}
		switch r.kind {
		case kindEvent:
			s.addTail(r.lsn, &r.ev)
		case kindTomb:
			s.applyTombstone(r.tomb)
			changed = true
		}
		return nil
	})
	if err != nil {
		if rt != nil {
			rt.cleanup()
		}
		s.snap.release()
		return nil, err
	}
	s.w = w
	s.durable = w.next - 1
	w.onDurable = s.onDurable
	w.start()
	if opts.ScrubOnOpen {
		s.scrubWG.Add(1)
		go func() {
			defer s.scrubWG.Done()
			s.ScrubLog()
		}()
	}
	if rt != nil {
		s.compactMu.Lock()
		failpoint("rebuild-start")
		gen := s.gen + 1
		built, err := s.routedParts(rt, gen)
		rt.cleanup()
		if err == nil {
			err = s.installRebuilt(built, s.durable, gen, rt.tombs)
		}
		s.compactMu.Unlock()
		if err != nil {
			s.Close()
			return nil, err
		}
		return s, nil
	}
	if changed {
		// Tombstones were replayed.
		s.compactMu.Lock()
		err := s.writeManifest()
		s.compactMu.Unlock()
		if err != nil {
			s.Close()
			return nil, err
		}
	}
	if err := s.removeOrphans(); err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// ScrubLog checks every segment of the log, cheaply where it can: startup skips sealed segments
// wholly covered by parts, so without this a damaged one stays unnoticed until a rebuild needs it.
// Queries do not read those segments, so damage does not stop the store: the result is reported
// here and by LogHealth. Segments being rewritten at that moment are checked by the next scrub.
func (s *Store) ScrubLog() error {
	s.mu.RLock()
	durable := s.durable
	s.mu.RUnlock()
	err := scrubLog(s.fs, s.logDir(), durable)
	if err != nil {
		s.scrubErr.Store(&err)
	} else {
		s.scrubErr.Store(nil)
	}
	return err
}

// LogHealth returns what the last scrub found.
func (s *Store) LogHealth() error {
	if e := s.scrubErr.Load(); e != nil {
		return *e
	}
	return nil
}

func scrubLog(fs FS, dir string, durable uint64) error {
	segs, err := listSegments(fs, dir)
	if err != nil {
		return err
	}
	var buf []byte
	for i, sg := range segs {
		if i < len(segs)-1 {
			if buf, err = scrubSealed(fs, dir, sg, buf); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			continue
		}
		data, err := readSegment(fs, dir, sg)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if len(data) < segHeaderSize {
			return nil
		}
		last := sg.base - 1
		scanFrames(data[segHeaderSize:], func(r record) error { last = r.lsn; return nil })
		if sg.base <= durable && last < durable {
			return fmt.Errorf("%w: segment %s ends at LSN %d, but %d is durable", ErrCorrupt, sg.name, last, durable)
		}
	}
	return nil
}

// replayTailBytes: a log without a manifest larger than this is not replayed into the tail.
const replayTailBytes = 32 << 20

func logBytes(fs FS, dir string) (int64, error) {
	names, err := fs.ReadDir(dir)
	if err != nil {
		return 0, err
	}
	var n int64
	for _, name := range names {
		f, err := fs.Open(filepath.Join(dir, name))
		if err != nil {
			return 0, err
		}
		sz, err := f.Size()
		f.Close()
		if err != nil {
			return 0, err
		}
		n += sz
	}
	return n, nil
}

// addTail requires exclusive access.
func (s *Store) addTail(lsn uint64, e *Event) {
	k := siteDay{e.Site, DayOf(e.TS)}
	m := s.tail[k]
	if m == nil {
		m = newMemDay(k.site, k.day)
		s.tail[k] = m
	}
	m.add(lsn, e)
	s.tailRows++
}

// applyTombstone removes what t covers from the tail and the current snapshot. Exclusive access.
func (s *Store) applyTombstone(t Tombstone) {
	known := false
	for _, x := range s.tombs {
		known = known || x.LSN == t.LSN
	}
	if !known {
		s.tombs = append(s.tombs, t)
	}
	for k, m := range s.tail {
		if t.Site != "" && t.Site != k.site {
			continue
		}
		if k.day*dayUS >= t.Before {
			continue
		}
		n := newMemDay(k.site, k.day)
		for i := range m.ts {
			if !(m.lsn[i] < t.LSN && t.Covers(k.site, m.ts[i])) {
				ev := m.event(i)
				n.add(m.lsn[i], &ev)
			}
		}
		s.tailRows += len(n.ts) - len(m.ts)
		if len(n.ts) == 0 {
			delete(s.tail, k)
		} else {
			s.tail[k] = n
		}
	}
	parts := cloneParts(s.snap.parts)
	drop := false
	for site, days := range parts {
		if t.Site != "" && t.Site != site {
			continue
		}
		for day := range days {
			// Tombstones are day-aligned; parts hold only events with lower LSNs.
			if (day+1)*dayUS <= t.Before {
				delete(days, day)
				drop = true
			}
		}
		if len(days) == 0 {
			delete(parts, site)
		}
	}
	if drop {
		old := s.snap
		s.snap = s.newSnapshot(parts)
		old.release()
	}
}

func (s *Store) onDurable(recs []durableRec, last uint64) {
	s.mu.Lock()
	for _, dr := range recs {
		r := dr.req
		if r.tomb != nil {
			s.applyTombstone(*r.tomb)
			continue
		}
		for i := range r.events {
			s.addTail(r.lsn+uint64(i), &r.events[i])
		}
	}
	s.durable = last
	over := s.opts.AutoCompactRows > 0 && s.tailRows >= s.opts.AutoCompactRows
	s.mu.Unlock()
	if over && s.compacting.CompareAndSwap(false, true) {
		s.bgWG.Add(1)
		go func() {
			defer s.bgWG.Done()
			defer s.compacting.Store(false)
			if err := s.Compact(); err != nil {
				s.w.fail(fmt.Errorf("background compaction: %w", err))
			}
		}()
	}
}

// Append durably logs events: it returns nil only after fsync. Concurrent calls share an fsync.
// A batch is valid as a whole or rejected as a whole.
func (s *Store) Append(events []Event) error {
	if len(events) == 0 {
		return nil
	}
	for i := range events {
		if err := events[i].Validate(); err != nil {
			return err
		}
	}
	return s.submit(&appendReq{events: events})
}

func (s *Store) submit(r *appendReq) error {
	if err := s.w.err(); err != nil {
		return err
	}
	r.done = make(chan error, 1)
	s.w.ch <- r
	return <-r.done
}

// Durable returns the last acknowledged LSN.
func (s *Store) Durable() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.durable
}

// TailRows returns the number of rows not yet compacted.
func (s *Store) TailRows() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.tailRows
}

func hexSite(site string) string { return hex.EncodeToString([]byte(site)) }

// writePart builds and durably names a part (not yet referenced by a manifest).
func (s *Store) writePart(site string, day int64, v dayView, gen uint64) (*part, manifestPart, error) {
	data, err := encodePart(site, v, PartVersion)
	if err != nil {
		return nil, manifestPart{}, err
	}
	rel := filepath.Join(hexSite(site), fmt.Sprintf("%d-%d.col", day, gen))
	dir := filepath.Join(s.partsDir(), hexSite(site))
	if err := s.fs.MkdirAll(dir); err != nil {
		return nil, manifestPart{}, err
	}
	path := filepath.Join(s.partsDir(), rel)
	f, err := s.fs.Create(path + ".tmp")
	if err != nil {
		return nil, manifestPart{}, err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return nil, manifestPart{}, err
	}
	failpoint("part-before-fsync")
	if err := f.Sync(); err != nil {
		f.Close()
		return nil, manifestPart{}, err
	}
	if err := f.Close(); err != nil {
		return nil, manifestPart{}, err
	}
	failpoint("part-before-rename")
	if err := s.fs.Rename(path+".tmp", path); err != nil {
		return nil, manifestPart{}, err
	}
	failpoint("part-after-rename")
	p, err := openPart(s.fs, path, viewIDs.Add(1), s.cache)
	if err != nil {
		return nil, manifestPart{}, err
	}
	return p, manifestPart{Site: site, Day: day, File: rel, Rows: v.Rows()}, nil
}

// writeManifest persists the current snapshot and tombstones. Caller holds compactMu.
func (s *Store) writeManifest() error {
	s.mu.RLock()
	m := &manifest{Version: manifestVersion, PartVersion: PartVersion, Watermark: s.watermark, Gen: s.gen, Tombstones: s.tombs}
	for site, days := range s.snap.parts {
		for day, p := range days {
			m.Parts = append(m.Parts, manifestPart{Site: site, Day: day, File: relPart(s, p), Rows: p.rows})
		}
	}
	s.mu.RUnlock()
	return writeFileAtomic(s.fs, s.manifestPath(), encodeManifest(m), "manifest")
}

func relPart(s *Store, p *part) string {
	r, _ := filepath.Rel(s.partsDir(), p.path)
	return r
}

// removeOrphans deletes part files no manifest references: leftovers of a crash, or files replaced
// by a compaction. Open readers keep their descriptors.
func (s *Store) removeOrphans() error {
	s.mu.RLock()
	live := map[string]bool{}
	for _, days := range s.snap.parts {
		for _, p := range days {
			live[relPart(s, p)] = true
		}
	}
	s.mu.RUnlock()
	dirs, err := s.fs.ReadDir(s.partsDir())
	if err != nil {
		return err
	}
	for _, d := range dirs {
		names, err := s.fs.ReadDir(filepath.Join(s.partsDir(), d))
		if err != nil {
			return err
		}
		removed := false
		for _, n := range names {
			if !live[filepath.Join(d, n)] {
				failpoint("orphan-remove")
				if err := s.fs.Remove(filepath.Join(s.partsDir(), d, n)); err != nil {
					return err
				}
				removed = true
			}
		}
		if removed {
			if err := s.fs.SyncDir(filepath.Join(s.partsDir(), d)); err != nil {
				return err
			}
		}
	}
	return nil
}

type buildJob struct {
	site string
	day  int64
	v    dayView
}

// syncPartDirs makes the names of newly written parts durable.
func (s *Store) syncPartDirs(sites map[string]bool) error {
	for site := range sites {
		if err := s.fs.SyncDir(filepath.Join(s.partsDir(), hexSite(site))); err != nil {
			return err
		}
	}
	if len(sites) > 0 {
		return s.fs.SyncDir(s.partsDir())
	}
	return nil
}

// routedParts turns a routed log into part files, one day at a time.
func (s *Store) routedParts(rt *dayRouter, gen uint64) (map[siteDay]*part, error) {
	out := map[siteDay]*part{}
	sites := map[string]bool{}
	var mu sync.Mutex
	closeAll := func() {
		for _, p := range out {
			p.f.Close()
		}
	}
	err := rt.eachDay(func(d *routedDay, m *memDay) error {
		p, _, err := s.writePart(d.key.site, d.key.day, newMerged(d.key.day, nil, m.snap()), gen)
		if err != nil {
			return err
		}
		mu.Lock()
		out[d.key] = p
		sites[d.key.site] = true
		mu.Unlock()
		return nil
	})
	if err != nil {
		closeAll()
		return nil, err
	}
	if err := s.syncPartDirs(sites); err != nil {
		closeAll()
		return nil, err
	}
	return out, nil
}

// clearTmp removes what an interrupted rebuild left behind.
func (s *Store) clearTmp() {
	names, err := s.fs.ReadDir(s.tmpDir())
	if err != nil {
		return
	}
	for _, n := range names {
		s.fs.Remove(filepath.Join(s.tmpDir(), n))
	}
}

// installRebuilt writes the manifest for a complete set of rebuilt parts and switches to them.
func (s *Store) installRebuilt(built map[siteDay]*part, w, gen uint64, tombs []Tombstone) error {
	parts := map[string]map[int64]*part{}
	m := &manifest{Version: manifestVersion, PartVersion: PartVersion, Watermark: w, Gen: gen, Tombstones: tombs}
	for k, p := range built {
		if parts[k.site] == nil {
			parts[k.site] = map[int64]*part{}
		}
		parts[k.site][k.day] = p
		m.Parts = append(m.Parts, manifestPart{Site: k.site, Day: k.day, File: relPart(s, p), Rows: p.rows})
	}
	failpoint("rebuild-before-manifest")
	if err := writeFileAtomic(s.fs, s.manifestPath(), encodeManifest(m), "manifest"); err != nil {
		for _, p := range built {
			p.f.Close()
		}
		return err
	}
	s.mu.Lock()
	old := s.snap
	s.snap = s.newSnapshot(parts)
	s.watermark, s.gen, s.tombs = w, gen, tombs
	for k, md := range s.tail {
		n := md.countUpTo(w)
		if n == 0 {
			continue
		}
		s.tailRows -= n
		if n == len(md.ts) {
			delete(s.tail, k)
			continue
		}
		rest := newMemDay(k.site, k.day)
		for i := n; i < len(md.ts); i++ {
			ev := md.event(i)
			rest.add(md.lsn[i], &ev)
		}
		s.tail[k] = rest
	}
	s.mu.Unlock()
	old.release()
	s.viewMu.Lock()
	clear(s.views)
	s.viewMu.Unlock()
	return s.removeOrphans()
}

// buildParts writes parts in parallel and fsyncs their directories.
func (s *Store) buildParts(jobs []buildJob, gen uint64) (map[siteDay]*part, error) {
	out := make(map[siteDay]*part, len(jobs))
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	var firstErr error
	for _, j := range jobs {
		wg.Add(1)
		sem <- struct{}{}
		go func(j buildJob) {
			defer wg.Done()
			defer func() { <-sem }()
			p, _, err := s.writePart(j.site, j.day, j.v, gen)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				if firstErr == nil {
					firstErr = err
				}
				return
			}
			out[siteDay{j.site, j.day}] = p
		}(j)
	}
	wg.Wait()
	closeAll := func() {
		for _, p := range out {
			p.f.Close()
		}
	}
	if firstErr != nil {
		closeAll()
		return nil, firstErr
	}
	dirs := map[string]bool{}
	for _, j := range jobs {
		dirs[filepath.Join(s.partsDir(), hexSite(j.site))] = true
	}
	for d := range dirs {
		if err := s.fs.SyncDir(d); err != nil {
			closeAll()
			return nil, err
		}
	}
	if len(dirs) > 0 {
		if err := s.fs.SyncDir(s.partsDir()); err != nil {
			closeAll()
			return nil, err
		}
	}
	return out, nil
}

// Compact moves everything acknowledged so far from the tail into part files.
// Crash safety: new parts are named uniquely and only count once the manifest (written last,
// atomically) references them and moves the watermark.
func (s *Store) Compact() error {
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	if err := s.w.err(); err != nil {
		return err
	}
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return errors.New("store closed")
	}
	w := s.durable
	var jobs []buildJob
	base := s.snap
	base.refs.Add(1)
	for k, m := range s.tail {
		n := m.countUpTo(w)
		if n == 0 {
			continue
		}
		var b dayView
		if p := base.parts[k.site][k.day]; p != nil {
			b = p
		}
		jobs = append(jobs, buildJob{k.site, k.day, newMerged(k.day, b, m.snapN(n))})
	}
	gen := s.gen + 1
	s.mu.RUnlock()
	defer base.release()
	if w == s.watermark && len(jobs) == 0 {
		return nil
	}
	failpoint("compact-start")
	built, err := s.buildParts(jobs, gen)
	if err != nil {
		return err
	}
	failpoint("compact-before-manifest")

	// Publish in memory and on disk. Write the manifest first: readers see the switch only after
	// it is durable, and the tail is not dropped before that.
	s.mu.Lock()
	parts := cloneParts(s.snap.parts)
	for k, p := range built {
		if parts[k.site] == nil {
			parts[k.site] = map[int64]*part{}
		}
		parts[k.site][k.day] = p
	}
	m := &manifest{Version: manifestVersion, PartVersion: PartVersion, Watermark: w, Gen: gen, Tombstones: s.tombs}
	for site, days := range parts {
		for day, p := range days {
			m.Parts = append(m.Parts, manifestPart{Site: site, Day: day, File: relPart(s, p), Rows: p.rows})
		}
	}
	s.mu.Unlock()
	if err := writeFileAtomic(s.fs, s.manifestPath(), encodeManifest(m), "manifest"); err != nil {
		for _, p := range built {
			p.f.Close()
		}
		return err
	}
	failpoint("compact-after-manifest")
	s.mu.Lock()
	old := s.snap
	s.snap = s.newSnapshot(parts)
	s.watermark, s.gen = w, gen
	for k, md := range s.tail {
		n := md.countUpTo(w)
		if n == 0 {
			continue
		}
		s.tailRows -= n
		if n == len(md.ts) {
			delete(s.tail, k)
			continue
		}
		rest := newMemDay(k.site, k.day)
		for i := n; i < len(md.ts); i++ {
			ev := md.event(i)
			rest.add(md.lsn[i], &ev)
		}
		s.tail[k] = rest
	}
	s.mu.Unlock()
	old.release()
	s.viewMu.Lock()
	clear(s.views)
	s.viewMu.Unlock()

	if err := s.removeOrphans(); err != nil {
		return err
	}
	failpoint("compact-after-orphans")
	if !s.opts.NoCompressLog {
		if err := compressSealed(s.fs, s.logDir(), s.activeSeqLowerBound()); err != nil {
			return err
		}
	}
	return nil
}

// activeSeqLowerBound returns a sequence number below which segments are certainly sealed: the
// active segment is the newest on disk and the writer may rotate concurrently, so only segments
// older than the newest are touched.
func (s *Store) activeSeqLowerBound() uint64 {
	segs, err := listSegments(s.fs, s.logDir())
	if err != nil || len(segs) == 0 {
		return 0
	}
	return segs[len(segs)-1].seq
}

// tombstoneOp logs a tombstone and persists its effect. The log record comes first: after a crash
// replay re-applies it.
func (s *Store) tombstoneOp(t Tombstone) error {
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	if err := s.submit(&appendReq{tomb: &t}); err != nil {
		return err
	}
	failpoint("tomb-after-log")
	if err := s.writeManifest(); err != nil {
		return err
	}
	failpoint("tomb-after-manifest")
	return s.removeOrphans()
}

// DeleteSite removes all current data of a site. Events appended later belong to a new life of the
// site. Run GCLog to erase the bytes from sealed log segments.
func (s *Store) DeleteSite(site string) error {
	if site == "" {
		return errors.New("empty site")
	}
	return s.tombstoneOp(Tombstone{Site: site, Before: wholeSite})
}

// DropBefore removes events of the given UTC days and older, for one site or for all ("" site).
func (s *Store) DropBefore(site string, firstKeptDay int64) error {
	return s.tombstoneOp(Tombstone{Site: site, Before: firstKeptDay * dayUS})
}

// ApplyRetention drops days older than n days before now.
func (s *Store) ApplyRetention(site string, n int, now time.Time) error {
	return s.DropBefore(site, DayOf(now.UnixMicro())-int64(n))
}

// GCLog physically removes dead events from the log and forensic torn-tail files. It seals the active
// segment first, so afterwards no byte of a deleted event remains in the log.
func (s *Store) GCLog() error {
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	if err := s.submit(&appendReq{rotate: true}); err != nil {
		return err
	}
	s.mu.RLock()
	tombs := append([]Tombstone(nil), s.tombs...)
	s.mu.RUnlock()
	active := s.activeSeqLowerBound()
	segs, err := listSegments(s.fs, s.logDir())
	if err != nil {
		return err
	}
	dead := func(r record) bool {
		if r.kind != kindEvent {
			return false
		}
		for _, t := range tombs {
			if r.lsn < t.LSN && t.Covers(r.ev.Site, r.ev.TS) {
				return true
			}
		}
		return false
	}
	for _, seg := range segs {
		if seg.seq >= active {
			continue
		}
		if err := gcSegment(s.fs, s.logDir(), seg, dead); err != nil {
			return err
		}
		failpoint("log-gc-segment")
	}
	names, err := s.fs.ReadDir(s.logDir())
	if err != nil {
		return err
	}
	for _, n := range names {
		if strings.Contains(n, ".torn-") {
			if err := s.fs.Remove(filepath.Join(s.logDir(), n)); err != nil {
				return err
			}
		}
	}
	return s.fs.SyncDir(s.logDir())
}

// RebuildDigests derives every part from the log alone, a day at a time, and returns the SHA-256 of
// each part's bytes keyed by "site/day". The log is not modified.
func RebuildDigests(fs FS, dir string, upTo uint64) (map[string]string, error) {
	if fs == nil {
		fs = OSFS
	}
	rt, err := routeLog(fs, filepath.Join(dir, "log"), filepath.Join(dir, "tmp"), upTo)
	if err != nil {
		return nil, err
	}
	defer rt.cleanup()
	out := map[string]string{}
	var mu sync.Mutex
	err = rt.eachDay(func(d *routedDay, m *memDay) error {
		b, err := encodePart(d.key.site, newMerged(d.key.day, nil, m.snap()), PartVersion)
		if err != nil {
			return err
		}
		h := sha256.Sum256(b)
		mu.Lock()
		out[d.key.site+"/"+strconv.FormatInt(d.key.day, 10)] = hex.EncodeToString(h[:])
		mu.Unlock()
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// PartDigests returns the SHA-256 of every live part file, keyed by "site/day", and the watermark
// they cover. Tail rows are not included: compact first to compare with RebuildDigests.
func (s *Store) PartDigests() (map[string]string, uint64, error) {
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	s.mu.RLock()
	w := s.watermark
	var ps []*part
	for _, days := range s.snap.parts {
		for _, p := range days {
			ps = append(ps, p)
		}
	}
	s.mu.RUnlock()
	out := map[string]string{}
	for _, p := range ps {
		b, err := s.fs.ReadFile(p.path)
		if err != nil {
			return nil, 0, err
		}
		h := sha256.Sum256(b)
		out[p.site+"/"+strconv.FormatInt(p.day, 10)] = hex.EncodeToString(h[:])
	}
	return out, w, nil
}

// Rebuild throws away all derived files and regenerates them from the log.
func (s *Store) Rebuild() error {
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	if err := s.w.err(); err != nil {
		return err
	}
	s.mu.RLock()
	w := s.durable
	gen := s.gen + 1
	s.mu.RUnlock()
	rt, err := routeLog(s.fs, s.logDir(), s.tmpDir(), w)
	if err != nil {
		return err
	}
	defer rt.cleanup()
	failpoint("rebuild-start")
	built, err := s.routedParts(rt, gen)
	if err != nil {
		return err
	}
	return s.installRebuilt(built, w, gen, rt.tombs)
}

// Repair is Rebuild under the name used after ErrPartCorrupt.
func (s *Store) Repair() error { return s.Rebuild() }

// Close stops the writer. Acknowledged events are already durable.
func (s *Store) Close() error {
	s.bgWG.Wait()
	s.scrubWG.Wait()
	s.compactMu.Lock()
	defer s.compactMu.Unlock()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()
	err := s.w.close()
	s.snap.release()
	return err
}

// Stats describes the store for tools and benchmarks.
type Stats struct {
	Parts, PartRows, TailRows int
	Watermark, Durable        uint64
	// RebuiltOnOpen: derived files could not be trusted at Open and were regenerated from the log.
	// The data is still right, but after a crash this means an ordering bug: a correct store never
	// needs it, so the power-loss test asserts it stays false.
	RebuiltOnOpen bool
	// TornBytes: Open cut a tail off the active segment, kept in a .torn-* file. TornValidFrames > 0
	// is the case worth a look: frames that were intact behind the damage. That happens with
	// reordered writes in a crash; it also happens if a bit flipped in the final batch before a
	// crash, the one case no later frame can prove acknowledged.
	TornBytes       int64
	TornValidFrames int
}

// Stats returns current counters.
func (s *Store) Stats() Stats {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st := Stats{TailRows: s.tailRows, Watermark: s.watermark, Durable: s.durable, RebuiltOnOpen: s.rebuiltOnOpen, TornBytes: s.w.tornBytes, TornValidFrames: s.w.tornValidFrames}
	for _, days := range s.snap.parts {
		for _, p := range days {
			st.Parts++
			st.PartRows += p.rows
		}
	}
	return st
}
