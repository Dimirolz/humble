package store

import (
	"container/heap"
	"encoding/binary"
	"slices"
)

// denseIndex maps the sorted per-day id lists of one site onto dense site-wide numbers, so distinct
// counting across days is a bitset over n bits instead of a merge of 16-byte ids. It is derived,
// in-memory only and rebuilt from the day lists when the set of views changes. Numbers ascend with
// the id, so each day's mapping is ascending too.
type denseIndex struct {
	sig  []uint64
	n    int
	maps map[uint64][]uint32 // view id -> day code -> dense number
}

func (d *denseIndex) size() int {
	t := 64
	for _, m := range d.maps {
		t += 4*len(m) + 64
	}
	return t
}

type idCursor struct {
	hi, lo uint64
	view   int
	code   uint32
	chunk  int
	pos    int
	buf    []UUID
}

type idHeap []*idCursor

func (h idHeap) Len() int { return len(h) }
func (h idHeap) Less(i, j int) bool {
	return h[i].hi < h[j].hi || (h[i].hi == h[j].hi && h[i].lo < h[j].lo)
}
func (h idHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *idHeap) Push(x any)   { *h = append(*h, x.(*idCursor)) }
func (h *idHeap) Pop() any {
	o := *h
	x := o[len(o)-1]
	*h = o[:len(o)-1]
	return x
}

// idSource is one day's sorted id list, read chunk by chunk.
type idSource struct {
	id     uint64
	n      int
	chunks int
	chunk  func(i int) ([]UUID, error)
}

func (c *idCursor) load(u UUID) {
	c.hi, c.lo = binary.BigEndian.Uint64(u[:8]), binary.BigEndian.Uint64(u[8:])
}

// advance moves to the next id of the source; ok=false at its end.
func (c *idCursor) advance(src *idSource) (bool, error) {
	c.pos++
	c.code++
	for c.pos >= len(c.buf) {
		c.chunk++
		if c.chunk >= src.chunks {
			return false, nil
		}
		b, err := src.chunk(c.chunk)
		if err != nil {
			return false, err
		}
		c.buf, c.pos = b, 0
	}
	c.load(c.buf[c.pos])
	return true, nil
}

// buildIndex is a k-way merge that holds one chunk per day. skipZero leaves the zero id out of the
// numbering (the "no stable id" code); its slot in a day's map is then 0 and must not be used.
func buildIndex(srcs []idSource, sig []uint64) (*denseIndex, error) {
	idx := &denseIndex{sig: sig, maps: make(map[uint64][]uint32, len(srcs))}
	h := make(idHeap, 0, len(srcs))
	maps := make([][]uint32, len(srcs))
	for i := range srcs {
		maps[i] = make([]uint32, srcs[i].n)
		idx.maps[srcs[i].id] = maps[i]
		if srcs[i].chunks == 0 {
			continue
		}
		c := &idCursor{view: i, chunk: -1, pos: -1, code: ^uint32(0)}
		ok, err := c.advance(&srcs[i])
		if err != nil {
			return nil, err
		}
		if ok {
			h = append(h, c)
		}
	}
	heap.Init(&h)
	n := -1
	var phi, plo uint64
	for len(h) > 0 {
		c := h[0]
		if n < 0 || c.hi != phi || c.lo != plo {
			n++
			phi, plo = c.hi, c.lo
		}
		if int(c.code) >= len(maps[c.view]) {
			return nil, ErrPartCorrupt
		}
		maps[c.view][c.code] = uint32(n)
		ok, err := c.advance(&srcs[c.view])
		if err != nil {
			return nil, err
		}
		if ok {
			heap.Fix(&h, 0)
		} else {
			heap.Pop(&h)
		}
	}
	idx.n = n + 1
	return idx, nil
}

const (
	maxAdhocDays = 3        // ranges this short get a throwaway index over just their days
	indexBudget  = 64 << 20 // total size of the kept indexes
)

func viewSig(views []dayView) []uint64 {
	sig := make([]uint64, len(views))
	for i, v := range views {
		sig[i] = v.ID()
	}
	return sig
}

func userSources(views []dayView) ([]idSource, error) {
	out := make([]idSource, len(views))
	for i, v := range views {
		n, err := v.NumUsers()
		if err != nil {
			return nil, err
		}
		ch, err := v.UserChunks()
		if err != nil {
			return nil, err
		}
		out[i] = idSource{id: v.ID(), n: n, chunks: ch, chunk: v.UserChunk}
	}
	return out, nil
}

func stableSources(views []dayView) ([]idSource, error) {
	out := make([]idSource, len(views))
	for i, v := range views {
		d, err := v.StableDict()
		if err != nil {
			return nil, err
		}
		out[i] = idSource{id: v.ID(), n: len(d), chunks: 1, chunk: func(int) ([]UUID, error) { return d, nil }}
	}
	return out, nil
}

// cachedIndex returns the site's index for exactly these views, building it if they changed.
func (s *Store) cachedIndex(cache map[string]*denseIndex, site string, views []dayView, sources func([]dayView) ([]idSource, error)) (*denseIndex, error) {
	sig := viewSig(views)
	s.idxMu.Lock()
	d := cache[site]
	s.idxMu.Unlock()
	if d != nil && slices.Equal(d.sig, sig) {
		return d, nil
	}
	srcs, err := sources(views)
	if err != nil {
		return nil, err
	}
	d, err = buildIndex(srcs, sig)
	if err != nil {
		return nil, err
	}
	s.idxMu.Lock()
	defer s.idxMu.Unlock()
	cache[site] = d
	total := 0
	for _, m := range []map[string]*denseIndex{s.userIdx, s.stblIdx} {
		for _, x := range m {
			total += x.size()
		}
	}
	for _, m := range []map[string]*denseIndex{s.userIdx, s.stblIdx} {
		for k, x := range m {
			if total <= indexBudget {
				return d, nil
			}
			if x != d {
				total -= x.size()
				delete(m, k)
			}
		}
	}
	return d, nil
}

// visitorIndex returns the numbering used to count distinct users of work. One day needs none (nil:
// day codes are already dense), a few days get a throwaway index, longer ranges share a kept one.
func (s *Store) visitorIndex(site string, views, work []dayView) (*denseIndex, error) {
	if len(work) <= 1 {
		return nil, nil
	}
	if len(work) <= maxAdhocDays {
		srcs, err := userSources(work)
		if err != nil {
			return nil, err
		}
		return buildIndex(srcs, nil)
	}
	return s.cachedIndex(s.userIdx, site, views, userSources)
}
