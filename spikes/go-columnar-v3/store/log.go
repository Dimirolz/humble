package store

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// Segment file: header, then frames [len u32][crc32c u32][payload]. A sealed segment ends
// with a kindSeal record. Segment names are <seq>-<baseLSN>.seg[.zst]; seq has no gaps.

const (
	segMagic      = "HMBLLOG1"
	segVersion    = uint32(1)
	segHeaderSize = 8 + 4 + 8 + 8 + 4
)

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// ErrCorrupt is a corruption that must not be repaired silently: the log is the source of truth.
var ErrCorrupt = errors.New("log corrupt")

func segHeader(seq, base uint64) []byte {
	b := make([]byte, segHeaderSize)
	copy(b, segMagic)
	binary.LittleEndian.PutUint32(b[8:], segVersion)
	binary.LittleEndian.PutUint64(b[12:], seq)
	binary.LittleEndian.PutUint64(b[20:], base)
	binary.LittleEndian.PutUint32(b[28:], crc32.Checksum(b[:28], castagnoli))
	return b
}

func parseSegHeader(b []byte) (seq, base uint64, err error) {
	if len(b) < segHeaderSize || string(b[:8]) != segMagic ||
		binary.LittleEndian.Uint32(b[28:]) != crc32.Checksum(b[:28], castagnoli) {
		return 0, 0, errors.New("bad segment header")
	}
	if v := binary.LittleEndian.Uint32(b[8:]); v != segVersion {
		return 0, 0, fmt.Errorf("unsupported log version %d", v)
	}
	return binary.LittleEndian.Uint64(b[12:]), binary.LittleEndian.Uint64(b[20:]), nil
}

func appendFrame(dst []byte, payload []byte) []byte {
	var h [8]byte
	binary.LittleEndian.PutUint32(h[:], uint32(len(payload)))
	binary.LittleEndian.PutUint32(h[4:], crc32.Checksum(payload, castagnoli))
	dst = append(dst, h[:]...)
	return append(dst, payload...)
}

// scanFrames calls fn for each valid record of body and returns the byte length of the valid
// prefix. It stops at the first invalid frame and never panics on arbitrary input. fn returning
// an error stops the scan.
func scanFrames(body []byte, fn func(record) error) (int, error) {
	return walkFrames(body, decodeRecord, fn, nil)
}

// walkFrames is scanFrames with a choice of decoder; rawFn also receives the frame's payload.
func walkFrames(body []byte, decode func([]byte) (record, error), fn func(record) error, rawFn func(*record, []byte) error) (int, error) {
	off := 0
	var last uint64
	first := true
	for {
		if len(body)-off < 8 {
			return off, nil
		}
		n := binary.LittleEndian.Uint32(body[off:])
		crc := binary.LittleEndian.Uint32(body[off+4:])
		if n == 0 || n > maxFrame || uint64(n) > uint64(len(body)-off-8) {
			return off, nil
		}
		p := body[off+8 : off+8+int(n)]
		if crc32.Checksum(p, castagnoli) != crc {
			return off, nil
		}
		var r record
		var err error
		if decode != nil {
			r, err = decode(p)
		} else {
			err = peekRecord(p, &r)
		}
		if err != nil {
			return off, nil
		}
		if !first && r.lsn <= last { // LSNs strictly increase within a segment
			return off, nil
		}
		first, last = false, r.lsn
		if fn != nil {
			if err := fn(r); err != nil {
				return off, err
			}
		}
		if rawFn != nil {
			if err := rawFn(&r, p); err != nil {
				return off, err
			}
		}
		off += 8 + int(n)
	}
}

type segInfo struct {
	seq, base uint64
	name      string
	zst       bool
}

var segRe = regexp.MustCompile(`^(\d{10})-(\d{20})\.seg(\.zst)?$`)

func segName(seq, base uint64) string { return fmt.Sprintf("%010d-%020d.seg", seq, base) }

func listSegments(fs FS, dir string) ([]segInfo, error) {
	names, err := fs.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	bySeq := map[uint64]segInfo{}
	for _, n := range names {
		m := segRe.FindStringSubmatch(n)
		if m == nil {
			continue
		}
		seq, _ := strconv.ParseUint(m[1], 10, 64)
		base, _ := strconv.ParseUint(m[2], 10, 64)
		si := segInfo{seq: seq, base: base, name: n, zst: m[3] != ""}
		bySeq[seq] = si // names are sorted, so a complete .zst twin wins over its raw file
	}
	out := make([]segInfo, 0, len(bySeq))
	for _, s := range bySeq {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].seq < out[j].seq })
	for i := 1; i < len(out); i++ {
		if out[i].seq != out[i-1].seq+1 {
			return nil, fmt.Errorf("%w: segment %d is missing", ErrCorrupt, out[i-1].seq+1)
		}
	}
	return out, nil
}

var zstdDecPool = sync.Pool{New: func() any {
	d, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(1<<31))
	if err != nil {
		panic(err)
	}
	return d
}}

func readSegment(fs FS, dir string, s segInfo) ([]byte, error) {
	return readSegmentBuf(fs, dir, s, nil)
}

// readSegmentBuf decodes into dst when given: a scan over many segments keeps one buffer.
func readSegmentBuf(fs FS, dir string, s segInfo, dst []byte) ([]byte, error) {
	data, err := fs.ReadFile(filepath.Join(dir, s.name))
	if err != nil {
		return nil, err
	}
	if s.zst {
		d := zstdDecPool.Get().(*zstd.Decoder)
		defer zstdDecPool.Put(d)
		out, err := d.DecodeAll(data, dst[:0])
		if err != nil {
			return nil, fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, err)
		}
		return out, nil
	}
	return data, nil
}

// wal is the append side of the log. A single goroutine owns active.
type wal struct {
	fs      FS
	dir     string
	segSize int64

	ch     chan *appendReq
	stop   chan struct{}
	done   chan struct{}
	buf    []byte
	active File
	seq    uint64
	size   int64
	next   uint64 // next LSN
	synced uint64 // the last LSN known to be fsynced
	marked uint64 // the largest durable LSN written in a mark

	tornBytes       int64 // recovery cut this many bytes off the active segment
	tornValidFrames int   // and this many of the frames in them looked valid

	onDurable func(recs []durableRec, lastLSN uint64)

	errMu  sync.Mutex
	failed error
}

type appendReq struct {
	events []Event
	tomb   *Tombstone
	rotate bool   // seal the active segment
	lsn    uint64 // first assigned LSN (or tombstone LSN)
	done   chan error
}

type durableRec struct{ req *appendReq }

// recoverLog validates the log. It truncates a torn tail of the last segment only, replays
// records with LSN > after into fn, and returns the WAL positioned for appending.
func recoverLog(fs FS, dir string, after uint64, segSize int64, fn func(record) error) (*wal, error) {
	if err := fs.MkdirAll(dir); err != nil {
		return nil, err
	}
	// Leftovers of an interrupted atomic write.
	names, err := fs.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	have := map[string]bool{}
	for _, n := range names {
		have[n] = true
	}
	for _, n := range names {
		// A raw segment whose .zst twin is complete: the crash hit between rename and remove.
		if filepath.Ext(n) == ".tmp" || have[n+".zst"] {
			if err := fs.Remove(filepath.Join(dir, n)); err != nil {
				return nil, err
			}
		}
	}
	segs, err := listSegments(fs, dir)
	if err != nil {
		return nil, err
	}
	w := &wal{fs: fs, dir: dir, segSize: segSize, next: after + 1, seq: 1}
	lastLSN := uint64(0)
	sealed := true // no segments: behave as after a seal
	var lastSeg segInfo
	var lastBody []byte
	for i, s := range segs {
		isLast := i == len(segs)-1
		// Segments wholly below the watermark are skipped on the fast path; the next segment's
		// base tells us this one ends before it. Checksums are verified by Verify/Rebuild.
		if !isLast && segs[i+1].base <= after+1 {
			continue
		}
		data, err := readSegment(fs, dir, s)
		if err != nil {
			return nil, err
		}
		seq, base, herr := parseSegHeader(data)
		if herr != nil {
			if isLast && len(data) <= segHeaderSize {
				// Crash while creating the segment: nothing in it was acknowledged.
				if err := fs.Remove(filepath.Join(dir, s.name)); err != nil {
					return nil, err
				}
				segs = segs[:i]
				if i > 0 {
					// The previous segment must be sealed; re-read it so we know where to continue.
					prev := segs[i-1]
					body, err := readSegment(fs, dir, prev)
					if err != nil {
						return nil, err
					}
					var seal bool
					var maxl uint64
					n, _ := scanFrames(body[segHeaderSize:], func(r record) error {
						maxl = r.lsn
						seal = r.kind == kindSeal
						return nil
					})
					if !seal || n != len(body)-segHeaderSize {
						return nil, fmt.Errorf("%w: segment %s not sealed", ErrCorrupt, prev.name)
					}
					lastLSN, sealed, lastSeg, lastBody = maxl, true, prev, nil
				} else {
					lastLSN, sealed = 0, true
				}
				break
			}
			return nil, fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, herr)
		}
		if seq != s.seq || base != s.base {
			return nil, fmt.Errorf("%w: segment %s: header says seq=%d base=%d", ErrCorrupt, s.name, seq, base)
		}
		body := data[segHeaderSize:]
		sealed = false
		maxl := base - 1
		n, ferr := scanFrames(body, func(r record) error {
			if r.lsn < base {
				return fmt.Errorf("%w: segment %s: lsn %d below base %d", ErrCorrupt, s.name, r.lsn, base)
			}
			maxl = r.lsn
			if r.kind == kindSeal {
				sealed = true
			} else if r.lsn > after {
				return fn(r)
			}
			return nil
		})
		if ferr != nil {
			return nil, ferr
		}
		if n != len(body) && !isLast {
			return nil, fmt.Errorf("%w: segment %s: bad frame at offset %d in a sealed segment", ErrCorrupt, s.name, n+segHeaderSize)
		}
		if !isLast && !sealed {
			return nil, fmt.Errorf("%w: segment %s is not sealed but is not the last", ErrCorrupt, s.name)
		}
		lastLSN = maxl
		lastSeg, lastBody = s, data[:segHeaderSize+n]
		if isLast && n != len(body) {
			if s.zst || sealed {
				return nil, fmt.Errorf("%w: segment %s: trailing garbage after a seal or in a compressed segment", ErrCorrupt, s.name)
			}
			// Decide before touching anything: a refusal must leave the log as it found it.
			proof, valid := inspectTail(body[n:], maxl)
			if proof {
				return nil, fmt.Errorf("%w: segment %s: bad frame at offset %d, and later frames show it was acknowledged", ErrCorrupt, s.name, n+segHeaderSize)
			}
			if maxl < after {
				return nil, fmt.Errorf("%w: segment %s: bad frame at offset %d, below the manifest watermark %d", ErrCorrupt, s.name, n+segHeaderSize, after)
			}
			w.tornBytes, w.tornValidFrames = int64(len(body)-n), valid
			// A torn tail. Nothing past the last fsync was acknowledged. Keep the bytes for forensics.
			torn := filepath.Join(dir, fmt.Sprintf("%s.torn-%d", s.name, segHeaderSize+n))
			if err := writeFileAtomic(fs, torn, body[n:], "torn"); err != nil {
				return nil, err
			}
			f, err := fs.OpenAppend(filepath.Join(dir, s.name))
			if err != nil {
				return nil, err
			}
			if err := f.Truncate(int64(segHeaderSize + n)); err != nil {
				f.Close()
				return nil, err
			}
			if err := f.Sync(); err != nil {
				f.Close()
				return nil, err
			}
			f.Close()
		}
	}
	if lastLSN < after {
		// The manifest claims more than the log holds. That cannot happen when fsync works, and
		// silently restarting LSNs below the watermark would hide later events from a rebuild.
		return nil, fmt.Errorf("%w: manifest watermark %d is beyond the log end %d", ErrCorrupt, after, lastLSN)
	}
	w.next = lastLSN + 1
	if len(segs) == 0 {
		w.seq = 1
		if err := w.createSegment(); err != nil {
			return nil, err
		}
	} else if sealed {
		w.seq = lastSeg.seq + 1
		if err := w.createSegment(); err != nil {
			return nil, err
		}
	} else {
		f, err := fs.OpenAppend(filepath.Join(dir, lastSeg.name))
		if err != nil {
			return nil, err
		}
		w.active, w.seq, w.size = f, lastSeg.seq, int64(len(lastBody))
		// What recovery read may be in the page cache only; marks must not claim it before this.
		if err := f.Sync(); err != nil {
			f.Close()
			return nil, err
		}
	}
	w.synced, w.marked = lastLSN, lastLSN
	return w, nil
}

// inspectTail looks at the bytes after the last good frame (LSN lastGood) of the active segment. A
// torn write can leave valid frames behind garbage, so a valid frame alone proves nothing. But a
// mark claiming a durable LSN above lastGood does: what follows lastGood had been fsynced, and only
// a later corruption can have damaged it. It returns that proof and the number of valid frames.
func inspectTail(tail []byte, lastGood uint64) (proof bool, valid int) {
	for off := 0; off+8 <= len(tail); {
		n := binary.LittleEndian.Uint32(tail[off:])
		if n >= 2 && n <= maxFrame && uint64(n) <= uint64(len(tail)-off-8) {
			p := tail[off+8 : off+8+int(n)]
			if crc32.Checksum(p, castagnoli) == binary.LittleEndian.Uint32(tail[off+4:]) {
				if r, err := decodeRecord(p); err == nil && r.lsn > lastGood {
					valid++
					if r.kind == kindMark && r.durable > lastGood {
						return true, valid
					}
					off += 8 + int(n)
					continue
				}
			}
		}
		off++
	}
	return false, valid
}

func (w *wal) createSegment() error {
	path := filepath.Join(w.dir, segName(w.seq, w.next))
	f, err := w.fs.Create(path)
	if err != nil {
		return err
	}
	h := segHeader(w.seq, w.next)
	failpoint("seg-create-before-header")
	if _, err := f.Write(h); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	failpoint("seg-create-before-dirsync")
	if err := w.fs.SyncDir(w.dir); err != nil {
		f.Close()
		return err
	}
	w.active, w.size = f, int64(len(h))
	return nil
}

func (w *wal) start() {
	w.ch = make(chan *appendReq, 1024)
	w.stop = make(chan struct{})
	w.done = make(chan struct{})
	go w.loop()
}

func (w *wal) fail(err error) {
	w.errMu.Lock()
	if w.failed == nil {
		w.failed = err
	}
	w.errMu.Unlock()
}

func (w *wal) err() error {
	w.errMu.Lock()
	defer w.errMu.Unlock()
	return w.failed
}

const maxBatchBytes = 8 << 20

func (w *wal) loop() {
	defer close(w.done)
	var batch []*appendReq
	for {
		batch = batch[:0]
		select {
		case r := <-w.ch:
			batch = append(batch, r)
		case <-w.stop:
			// Answer whatever is still queued.
			for {
				select {
				case r := <-w.ch:
					r.done <- errors.New("store closed")
				default:
					return
				}
			}
		}
	drain:
		for len(batch) < 4096 {
			select {
			case r := <-w.ch:
				batch = append(batch, r)
			default:
				break drain
			}
		}
		err := w.err()
		if err == nil {
			err = w.commit(batch)
			if err != nil {
				// fsync failure leaves the page cache state unknown (fsyncgate): stop for good.
				w.fail(err)
			}
		}
		for _, r := range batch {
			r.done <- err
		}
	}
}

// commit writes, fsyncs, publishes and only then lets the caller acknowledge.
func (w *wal) commit(batch []*appendReq) error {
	if w.size >= w.segSize {
		if err := w.rotate(); err != nil {
			return err
		}
	}
	b := w.buf[:0]
	var payload []byte
	lsn := w.next
	rotate := false
	for _, r := range batch {
		if r.tomb != nil || len(r.events) > 0 {
			payload = appendMark(payload[:0], lsn, w.synced)
			b = appendFrame(b, payload)
			w.marked = w.synced
			lsn++
			break
		}
	}
	for _, r := range batch {
		r.lsn = lsn
		rotate = rotate || r.rotate
		if r.tomb != nil {
			r.tomb.LSN = lsn
			payload = appendTomb(payload[:0], lsn, *r.tomb)
			b = appendFrame(b, payload)
			lsn++
			continue
		}
		for i := range r.events {
			payload = appendEvent(payload[:0], lsn, &r.events[i])
			b = appendFrame(b, payload)
			lsn++
		}
	}
	w.buf = b
	if len(b) == 0 {
		if rotate {
			return w.rotate()
		}
		return nil
	}
	failpoint("wal-before-write")
	if len(b) > 4096 {
		// Tear the write now and then under the crash worker.
		cut := len(b) / 2
		if Failpoint != nil {
			if _, err := w.active.Write(b[:cut]); err != nil {
				return err
			}
			failpoint("wal-mid-write")
			if _, err := w.active.Write(b[cut:]); err != nil {
				return err
			}
		} else if _, err := w.active.Write(b); err != nil {
			return err
		}
	} else if _, err := w.active.Write(b); err != nil {
		return err
	}
	failpoint("wal-before-fsync")
	if err := w.active.Sync(); err != nil {
		return err
	}
	failpoint("wal-after-fsync")
	w.size += int64(len(b))
	w.next = lsn
	w.synced = lsn - 1
	recs := make([]durableRec, len(batch))
	for i, r := range batch {
		recs[i] = durableRec{r}
	}
	w.onDurable(recs, lsn-1)
	if rotate {
		return w.rotate()
	}
	return nil
}

func (w *wal) rotate() error {
	var payload []byte
	payload = appendSeal(payload, w.next)
	frame := appendFrame(nil, payload)
	if _, err := w.active.Write(frame); err != nil {
		return err
	}
	if err := w.active.Sync(); err != nil {
		return err
	}
	failpoint("wal-rotate-after-seal")
	if err := w.active.Close(); err != nil {
		return err
	}
	w.next++
	w.seq++
	return w.createSegment()
}

func (w *wal) close() error {
	close(w.stop)
	<-w.done
	if w.active == nil {
		return nil
	}
	// A last mark, so that a clean shutdown also protects the final batch.
	if w.err() == nil && w.marked < w.synced {
		frame := appendFrame(nil, appendMark(nil, w.next, w.synced))
		if _, err := w.active.Write(frame); err == nil {
			w.active.Sync()
		}
	}
	return w.active.Close()
}

// compressSealed zstd-compresses sealed segments. The compressed file holds the same bytes;
// rename is atomic, then the raw twin goes.
func compressSealed(fs FS, dir string, activeSeq uint64) error {
	segs, err := listSegments(fs, dir)
	if err != nil {
		return err
	}
	for _, s := range segs {
		if s.zst || s.seq >= activeSeq {
			continue
		}
		data, err := readSegment(fs, dir, s)
		if err != nil {
			return err
		}
		enc := newEncoder()
		out := appendSegTrailer(enc.EncodeAll(data, nil))
		encoderPool.Put(enc)
		path := filepath.Join(dir, s.name)
		if err := writeFileAtomic(fs, path+".zst", out, "seg-compress"); err != nil {
			return err
		}
		failpoint("seg-compress-before-remove")
		if err := fs.Remove(path); err != nil {
			return err
		}
	}
	return fs.SyncDir(dir)
}

// A compressed segment ends in a zstd skippable frame holding the CRC-32C of everything before it,
// so a scrub can check a sealed segment without decompressing it. Decoders skip the frame.
const (
	segTrailerSize  = 16
	segTrailerMagic = 0x184D2A5E
	segTrailerTag   = "HCRC"
)

func appendSegTrailer(b []byte) []byte {
	crc := crc32.Checksum(b, castagnoli)
	b = binary.LittleEndian.AppendUint32(b, segTrailerMagic)
	b = binary.LittleEndian.AppendUint32(b, 8)
	b = append(b, segTrailerTag...)
	return binary.LittleEndian.AppendUint32(b, crc)
}

// scrubSealed checks one sealed segment; buf is reused between calls.
func scrubSealed(fs FS, dir string, s segInfo, buf []byte) ([]byte, error) {
	if s.zst {
		ok, err := scrubTrailer(fs, filepath.Join(dir, s.name), &buf)
		if err != nil {
			return buf, fmt.Errorf("segment %s: %w", s.name, err)
		}
		if ok {
			return buf, nil
		}
	}
	// No trailer (written before there were any), or not compressed: read every frame.
	data, err := readSegment(fs, dir, s)
	if err != nil {
		return buf, fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, err)
	}
	if _, _, err := parseSegHeader(data); err != nil {
		return buf, fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, err)
	}
	sealed := false
	body := data[segHeaderSize:]
	n, _ := scanFrames(body, func(r record) error {
		sealed = sealed || r.kind == kindSeal
		return nil
	})
	if n != len(body) || !sealed {
		return buf, fmt.Errorf("%w: segment %s: bad frame at offset %d", ErrCorrupt, s.name, n+segHeaderSize)
	}
	return buf, nil
}

// scrubTrailer reports false if the file has no trailer, and ErrCorrupt if the checksum differs.
func scrubTrailer(fs FS, path string, buf *[]byte) (bool, error) {
	f, err := fs.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	size, err := f.Size()
	if err != nil {
		return false, err
	}
	if size < segTrailerSize {
		return false, nil
	}
	var tr [segTrailerSize]byte
	if _, err := f.ReadAt(tr[:], size-segTrailerSize); err != nil {
		return false, err
	}
	if binary.LittleEndian.Uint32(tr[0:]) != segTrailerMagic || binary.LittleEndian.Uint32(tr[4:]) != 8 || string(tr[8:12]) != segTrailerTag {
		// A flip may have hit the trailer itself; reading the frames decides.
		return false, nil
	}
	if cap(*buf) < 1<<20 {
		*buf = make([]byte, 1<<20)
	}
	b := (*buf)[:1<<20]
	crc := uint32(0)
	for off, end := int64(0), size-segTrailerSize; off < end; {
		n := min(int64(len(b)), end-off)
		if _, err := f.ReadAt(b[:n], off); err != nil {
			return false, err
		}
		crc = crc32.Update(crc, castagnoli, b[:n])
		off += n
	}
	if crc != binary.LittleEndian.Uint32(tr[12:]) {
		return false, fmt.Errorf("%w: checksum mismatch", ErrCorrupt)
	}
	return true, nil
}

// ScanLog walks every record in the log, verifying all checksums. Used by rebuild and verify.
// Records with LSN > upTo are ignored. A bad frame in a sealed segment is an error; in the last
// segment it ends the scan (it can be a concurrent writer's in-flight append, or a torn tail).
func scanLog(fs FS, dir string, upTo uint64, fn func(record) error) error {
	return scanSegments(fs, dir, upTo, decodeRecord, fn, nil)
}

// scanLogFrames is scanLog for rebuild's routing pass: records are only peeked at, and the frame's
// bytes are valid during the callback.
func scanLogFrames(fs FS, dir string, upTo uint64, fn func(*record, []byte) error) error {
	return scanSegments(fs, dir, upTo, nil, nil, fn)
}

func scanSegments(fs FS, dir string, upTo uint64, decode func([]byte) (record, error), fn func(record) error, rawFn func(*record, []byte) error) error {
	segs, err := listSegments(fs, dir)
	if err != nil {
		return err
	}
	var buf []byte
	for i, s := range segs {
		data, err := readSegmentBuf(fs, dir, s, buf)
		if err != nil {
			return err
		}
		if s.zst {
			buf = data
		}
		seq, base, herr := parseSegHeader(data)
		isLast := i == len(segs)-1
		if herr != nil {
			if isLast && len(data) <= segHeaderSize {
				return nil
			}
			return fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, herr)
		}
		if seq != s.seq || base != s.base {
			return fmt.Errorf("%w: segment %s: header mismatch", ErrCorrupt, s.name)
		}
		body := data[segHeaderSize:]
		var sealed bool
		stop := errors.New("stop")
		wrap := func(r record) error {
			if r.lsn > upTo {
				return stop
			}
			if r.kind == kindSeal {
				sealed = true
				return nil
			}
			return fn(r)
		}
		wrapRaw := func(r *record, p []byte) error {
			if r.lsn > upTo {
				return stop
			}
			if r.kind == kindSeal {
				sealed = true
				return nil
			}
			return rawFn(r, p)
		}
		var n int
		var ferr error
		if rawFn != nil {
			n, ferr = walkFrames(body, nil, nil, wrapRaw)
		} else {
			n, ferr = walkFrames(body, decode, wrap, nil)
		}
		if errors.Is(ferr, stop) {
			return nil
		}
		if ferr != nil {
			return ferr
		}
		if !isLast && (n != len(body) || !sealed) {
			return fmt.Errorf("%w: segment %s: bad frame at offset %d", ErrCorrupt, s.name, n+segHeaderSize)
		}
	}
	return nil
}

// gcSegment rewrites a sealed segment without the events dead(lsn, site, ts) reports.
func gcSegment(fs FS, dir string, s segInfo, dead func(r record) bool) error {
	data, err := readSegment(fs, dir, s)
	if err != nil {
		return err
	}
	if _, _, err := parseSegHeader(data); err != nil {
		return fmt.Errorf("%w: segment %s: %v", ErrCorrupt, s.name, err)
	}
	var out bytes.Buffer
	bw := bufio.NewWriter(&out)
	bw.Write(data[:segHeaderSize])
	body := data[segHeaderSize:]
	off := 0
	removed := 0
	n, err := scanFrames(body, func(r record) error {
		fl := 8 + int(binary.LittleEndian.Uint32(body[off:]))
		if dead(r) {
			removed++
		} else {
			bw.Write(body[off : off+fl])
		}
		off += fl
		return nil
	})
	if err != nil {
		return err
	}
	if n != len(body) {
		return fmt.Errorf("%w: segment %s: bad frame", ErrCorrupt, s.name)
	}
	if removed == 0 {
		return nil
	}
	bw.Flush()
	raw := out.Bytes()
	path := filepath.Join(dir, s.name)
	if s.zst {
		enc := newEncoder()
		raw = appendSegTrailer(enc.EncodeAll(raw, nil))
		encoderPool.Put(enc)
	}
	return writeFileAtomic(fs, path, raw, "log-gc")
}
