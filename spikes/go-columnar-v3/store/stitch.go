package store

import (
	"slices"
	"strings"
)

// Stitching links session fragments across UTC midnight. A fragment depends only on its day's
// events, so a part is never rewritten because the next day continued one of its sessions; the
// whole-session attributes are computed here, on read, from each day's edge fragments.

type chainAttr struct {
	first, last int64
	pv          int64
	entry, exit string
}

// viewChains lists a view's stitched fragments, sorted by fragment: all others are whole sessions.
type viewChains struct {
	frag  []int32
	chain []int32
}

type stitch struct {
	sig     []uint64
	chains  []chainAttr
	chainOf map[uint64]*viewChains
}

// linkDays finds (fragment in a, fragment in b) pairs where the user's last fragment of day a and
// first fragment of the next day b are at most the session gap apart. Indices are into the tables.
func linkDays(a, b *edgeTable) [][2]int32 {
	var out [][2]int32
	ia, ib := 0, 0
	for ia < a.n() && ib < b.n() {
		if a.flags[ia]&edgeLast == 0 {
			ia++
			continue
		}
		if b.flags[ib]&edgeFirst == 0 {
			ib++
			continue
		}
		c := compareUUID(a.user[ia], b.user[ib])
		switch {
		case c < 0:
			ia++
		case c > 0:
			ib++
		default:
			if b.first[ib]-a.last[ia] <= gapUS {
				out = append(out, [2]int32{int32(ia), int32(ib)})
			}
			ia++
			ib++
		}
	}
	return out
}

// buildStitch folds the links of a site's days (ascending by day) into chains. It keeps only the
// edge tables of two adjacent days at a time.
func buildStitch(views []dayView) (*stitch, error) {
	st := &stitch{chainOf: map[uint64]*viewChains{}}
	for _, v := range views {
		st.sig = append(st.sig, v.ID())
	}
	intern := map[string]string{}
	in := func(s string) string {
		if x, ok := intern[s]; ok {
			return x
		}
		x := strings.Clone(s)
		intern[x] = x
		return x
	}
	type dayChains map[int32]int32 // edge fragment -> chain
	finish := func(v dayView, m dayChains) {
		if len(m) == 0 {
			return
		}
		frags := make([]int32, 0, len(m))
		for f := range m {
			frags = append(frags, f)
		}
		slices.Sort(frags)
		vc := &viewChains{frag: frags, chain: make([]int32, len(frags))}
		for i, f := range frags {
			vc.chain[i] = m[f]
		}
		st.chainOf[v.ID()] = vc
	}
	var prev dayView
	var pe *edgeTable
	var pd *strDict
	pm := dayChains{}
	for _, v := range views {
		e, err := v.Edges()
		if err != nil {
			return nil, err
		}
		d, err := v.Dict(DimPath)
		if err != nil {
			return nil, err
		}
		cm := dayChains{}
		if prev != nil && v.Day() == prev.Day()+1 {
			for _, l := range linkDays(pe, e) {
				ia, ib := l[0], l[1]
				fa, fb := pe.frag[ia], e.frag[ib]
				id, ok := pm[fa]
				if !ok {
					id = int32(len(st.chains))
					st.chains = append(st.chains, chainAttr{first: pe.first[ia], last: pe.last[ia], pv: int64(pe.pv[ia]),
						entry: in(pd.Get(int(pe.entry[ia]))), exit: in(pd.Get(int(pe.exit[ia])))})
					pm[fa] = id
				}
				c := &st.chains[id]
				cm[fb] = id
				c.last = e.last[ib]
				if e.pv[ib] > 0 {
					if c.pv == 0 {
						c.entry = in(d.Get(int(e.entry[ib])))
					}
					c.exit = in(d.Get(int(e.exit[ib])))
				}
				c.pv += int64(e.pv[ib])
			}
		}
		if prev != nil {
			finish(prev, pm)
		}
		prev, pe, pd, pm = v, e, d, cm
	}
	if prev != nil {
		finish(prev, pm)
	}
	return st, nil
}
