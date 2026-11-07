// Package store is a pure-Go, append-only analytics store: a checksummed event log is
// the single source of truth, per-(site, UTC day) columnar files are derived from it,
// and sessions are derived from events.
package store

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"unicode/utf8"
)

// Event types.
const (
	TypePageview uint8 = 0
	TypeCustom   uint8 = 1
)

// Row-level string dimensions. Adding an entry here (at the end) adds a column:
// old log records and old part files read it as "".
const (
	DimPath = iota
	DimHost
	DimRefHost
	DimRefPath
	DimCountry
	DimCity
	DimOS
	DimOSVersion
	DimBrowser
	DimBrowserVersion
	DimDevice
	DimUTMMedium
	DimUTMSource
	DimUTMCampaign
	DimUTMContent
	DimUTMTerm
	DimEventName
	DimProps
	NumDims
)

// DimNames maps a dimension index to its query name.
var DimNames = [NumDims]string{"path", "host", "ref_host", "ref_path", "country", "city", "os", "os_version",
	"browser", "browser_version", "device", "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term",
	"event_name", "props"}

// UUID is a 16-byte id. The zero value means "absent" for Stable.
type UUID = [16]byte

// Event is one raw event. TS is microseconds since the epoch, UTC.
type Event struct {
	Type   uint8
	Site   string
	TS     int64
	User   UUID // humble's daily-rotating visitor hash
	Stable UUID // optional long-lived id (see README, retention); zero when absent
	Strs   [NumDims]string
}

const (
	maxStr   = 1 << 16
	minTS    = 946684800000000  // 2000-01-01
	maxTS    = 4102444800000000 // 2100-01-01
	dayUS    = int64(86400_000_000)
	gapUS    = int64(1800_000_000) // session inactivity timeout, 30 minutes
	maxFrame = 1 << 22
)

// ErrInvalidEvent is returned by Append for events that may not enter the log.
var ErrInvalidEvent = errors.New("invalid event")

// Validate checks what must hold for an event to enter the log.
func (e *Event) Validate() error {
	if e.Site == "" || len(e.Site) > 255 || !utf8.ValidString(e.Site) {
		return fmt.Errorf("%w: bad site %q", ErrInvalidEvent, e.Site)
	}
	if e.TS < minTS || e.TS >= maxTS {
		return fmt.Errorf("%w: ts %d out of range", ErrInvalidEvent, e.TS)
	}
	if e.Type > TypeCustom {
		return fmt.Errorf("%w: type %d", ErrInvalidEvent, e.Type)
	}
	for i := range e.Strs {
		s := e.Strs[i]
		if len(s) > maxStr || !utf8.ValidString(s) {
			return fmt.Errorf("%w: dimension %s is too long or not UTF-8", ErrInvalidEvent, DimNames[i])
		}
		for j := 0; j < len(s); j++ {
			if s[j] == 0 {
				return fmt.Errorf("%w: dimension %s contains NUL", ErrInvalidEvent, DimNames[i])
			}
		}
	}
	return nil
}

// Log record kinds. Their encoding is forever: see TestLogGolden.
const (
	kindEvent uint8 = 1
	kindTomb  uint8 = 2
	kindSeal  uint8 = 3
	kindMark  uint8 = 4 // "everything up to this LSN was fsynced before this frame was written"
)

// Tombstone drops events with a lower LSN whose site matches (empty = all sites) and
// whose TS is below Before.
type Tombstone struct {
	LSN    uint64 `json:"lsn"`
	Site   string `json:"site"`
	Before int64  `json:"before"`
}

// Covers reports whether the tombstone removes an event of site at ts.
func (t Tombstone) Covers(site string, ts int64) bool {
	return (t.Site == "" || t.Site == site) && ts < t.Before
}

const wholeSite = math.MaxInt64

type record struct {
	kind    uint8
	lsn     uint64
	ev      Event     // kindEvent
	tomb    Tombstone // kindTomb
	durable uint64    // kindMark

	siteBytes []byte // peekRecord only: the event's site, a view of the frame
}

func appendStr(b []byte, s string) []byte {
	b = binary.AppendUvarint(b, uint64(len(s)))
	return append(b, s...)
}

// appendEvent encodes an event payload. Trailing empty strings are not stored.
func appendEvent(b []byte, lsn uint64, e *Event) []byte {
	b = append(b, kindEvent)
	b = binary.AppendUvarint(b, lsn)
	b = appendStr(b, e.Site)
	b = append(b, e.Type)
	b = binary.AppendVarint(b, e.TS)
	b = append(b, e.User[:]...)
	if e.Stable == (UUID{}) {
		b = append(b, 0)
	} else {
		b = append(b, 1)
		b = append(b, e.Stable[:]...)
	}
	n := NumDims
	for n > 0 && e.Strs[n-1] == "" {
		n--
	}
	b = binary.AppendUvarint(b, uint64(n))
	for i := 0; i < n; i++ {
		b = appendStr(b, e.Strs[i])
	}
	return b
}

func appendTomb(b []byte, lsn uint64, t Tombstone) []byte {
	b = append(b, kindTomb)
	b = binary.AppendUvarint(b, lsn)
	b = appendStr(b, t.Site)
	return binary.AppendVarint(b, t.Before)
}

func appendSeal(b []byte, lsn uint64) []byte {
	b = append(b, kindSeal)
	return binary.AppendUvarint(b, lsn)
}

func appendMark(b []byte, lsn, durable uint64) []byte {
	b = append(b, kindMark)
	b = binary.AppendUvarint(b, lsn)
	return binary.AppendUvarint(b, durable)
}

var errDecode = errors.New("malformed record")

func readStr(b []byte) (string, []byte, error) {
	n, k := binary.Uvarint(b)
	if k <= 0 || n > uint64(len(b)-k) {
		return "", nil, errDecode
	}
	return string(b[k : k+int(n)]), b[k+int(n):], nil
}

// decodeRecord parses a frame payload. It never panics on arbitrary input.
func decodeRecord(b []byte) (record, error) {
	var r record
	if len(b) < 2 {
		return r, errDecode
	}
	r.kind = b[0]
	b = b[1:]
	lsn, k := binary.Uvarint(b)
	if k <= 0 {
		return r, errDecode
	}
	r.lsn = lsn
	b = b[k:]
	var err error
	switch r.kind {
	case kindSeal:
		if len(b) != 0 {
			return r, errDecode
		}
	case kindMark:
		v, k := binary.Uvarint(b)
		if k <= 0 || k != len(b) || v >= lsn {
			return r, errDecode
		}
		r.durable = v
	case kindTomb:
		if r.tomb.Site, b, err = readStr(b); err != nil {
			return r, err
		}
		v, k := binary.Varint(b)
		if k <= 0 || k != len(b) {
			return r, errDecode
		}
		r.tomb.Before, r.tomb.LSN = v, lsn
	case kindEvent:
		e := &r.ev
		if e.Site, b, err = readStr(b); err != nil {
			return r, err
		}
		if len(b) < 1 {
			return r, errDecode
		}
		e.Type = b[0]
		b = b[1:]
		v, k := binary.Varint(b)
		if k <= 0 {
			return r, errDecode
		}
		e.TS = v
		b = b[k:]
		if len(b) < 17 {
			return r, errDecode
		}
		copy(e.User[:], b[:16])
		has := b[16]
		b = b[17:]
		if has > 1 {
			return r, errDecode
		}
		if has == 1 {
			if len(b) < 16 {
				return r, errDecode
			}
			copy(e.Stable[:], b[:16])
			b = b[16:]
		}
		n, k := binary.Uvarint(b)
		if k <= 0 || n > 1024 {
			return r, errDecode
		}
		b = b[k:]
		for i := 0; i < int(n); i++ {
			var s string
			if s, b, err = readStr(b); err != nil {
				return r, err
			}
			if i < NumDims { // a record from a newer writer: unknown dimensions are ignored
				e.Strs[i] = s
			}
		}
		if len(b) != 0 {
			return r, errDecode
		}
		if err := e.Validate(); err != nil {
			return r, errDecode
		}
	default:
		return r, errDecode
	}
	return r, nil
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a < 0) != (b < 0) {
		q--
	}
	return q
}

// DayOf is the UTC day number of a timestamp.
func DayOf(ts int64) int64 { return floorDiv(ts, dayUS) }

// EncodeEvent appends one event in the log's encoding, for piping events between processes.
func EncodeEvent(b []byte, e *Event) []byte { return appendEvent(b, 1, e) }

// DecodeEvent is the inverse of EncodeEvent.
func DecodeEvent(p []byte) (Event, error) {
	r, err := decodeRecord(p)
	if err != nil {
		return Event{}, err
	}
	if r.kind != kindEvent {
		return Event{}, errDecode
	}
	return r.ev, nil
}
