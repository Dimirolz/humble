package store

// Stitching links session fragments across UTC midnight. A fragment depends only on its day's
// events, so a part is never rewritten because the next day continued one of its sessions; the
// whole-session attributes are computed here, on read, from small link lists.

type chainAttr struct {
	first, last int64
	pv          int64
	entry, exit string
}

type stitch struct {
	sig     []uint64
	chains  []chainAttr
	chainOf map[uint64][]int32 // view id -> per-fragment chain id, -1 when not stitched
	links   map[[2]uint64][][2]int32
}

// linkDays finds (fragment in a, fragment in b) pairs where the user's last fragment of day a and
// first fragment of the next day b are at most the session gap apart.
func linkDays(a, b *fragTable) [][2]int32 {
	var out [][2]int32
	ia, ib := 0, 0
	na, nb := a.n(), b.n()
	for ia < na && ib < nb {
		// last fragment of the user at ia
		ua := a.users[a.user[ia]]
		la := ia
		for la+1 < na && a.user[la+1] == a.user[ia] {
			la++
		}
		ub := b.users[b.user[ib]]
		c := compareUUID(ua, ub)
		switch {
		case c < 0:
			ia = la + 1
		case c > 0:
			u := b.user[ib]
			for ib < nb && b.user[ib] == u {
				ib++
			}
		default:
			if b.first[ib]-a.last[la] <= gapUS {
				out = append(out, [2]int32{int32(la), int32(ib)})
			}
			ia = la + 1
			u := b.user[ib]
			for ib < nb && b.user[ib] == u {
				ib++
			}
		}
	}
	return out
}

// buildStitch folds the links of a site's days (ascending by day) into chains.
func buildStitch(views []dayView, prev *stitch) (*stitch, error) {
	st := &stitch{chainOf: map[uint64][]int32{}, links: map[[2]uint64][][2]int32{}}
	for _, v := range views {
		st.sig = append(st.sig, v.ID())
	}
	type dayFrags struct {
		v dayView
		t *fragTable
		d []string
	}
	frs := make([]dayFrags, len(views))
	for i, v := range views {
		t, err := v.Frags()
		if err != nil {
			return nil, err
		}
		_, d, err := v.Dim(DimPath)
		if err != nil {
			return nil, err
		}
		frs[i] = dayFrags{v, t, d}
	}
	for i := 1; i < len(frs); i++ {
		a, b := frs[i-1], frs[i]
		if b.v.Day() != a.v.Day()+1 {
			continue
		}
		key := [2]uint64{a.v.ID(), b.v.ID()}
		var ls [][2]int32
		cached := false
		if prev != nil {
			ls, cached = prev.links[key]
		}
		if !cached {
			ls = linkDays(a.t, b.t)
		}
		st.links[key] = ls
		if len(ls) == 0 {
			continue
		}
		ca := st.chainOf[a.v.ID()]
		cb := st.chainOf[b.v.ID()]
		if ca == nil {
			ca = newChainIdx(a.t.n())
			st.chainOf[a.v.ID()] = ca
		}
		if cb == nil {
			cb = newChainIdx(b.t.n())
			st.chainOf[b.v.ID()] = cb
		}
		for _, l := range ls {
			fa, fb := l[0], l[1]
			id := ca[fa]
			if id < 0 {
				id = int32(len(st.chains))
				st.chains = append(st.chains, chainAttr{first: a.t.first[fa], last: a.t.last[fa], pv: int64(a.t.pv[fa]),
					entry: a.d[a.t.entry[fa]], exit: a.d[a.t.exit[fa]]})
				ca[fa] = id
			}
			c := &st.chains[id]
			cb[fb] = id
			c.last = b.t.last[fb]
			if b.t.pv[fb] > 0 {
				if c.pv == 0 {
					c.entry = b.d[b.t.entry[fb]]
				}
				c.exit = b.d[b.t.exit[fb]]
			}
			c.pv += int64(b.t.pv[fb])
		}
	}
	return st, nil
}

func newChainIdx(n int) []int32 {
	x := make([]int32, n)
	for i := range x {
		x[i] = -1
	}
	return x
}

// sessionDim returns per-fragment codes and a dictionary for entry_page or exit_page with chains
// resolved. The dictionary extends the path dictionary with strings from other days.
func (st *stitch) sessionDim(v dayView, t *fragTable, dict []string, exit bool) ([]uint32, []string) {
	base := t.entry
	if exit {
		base = t.exit
	}
	co := st.chainOf[v.ID()]
	if co == nil {
		return base, dict
	}
	codes := make([]uint32, len(base))
	copy(codes, base)
	d := dict[:len(dict):len(dict)]
	extra := map[string]uint32{}
	for f, c := range co {
		if c < 0 {
			continue
		}
		s := st.chains[c].entry
		if exit {
			s = st.chains[c].exit
		}
		code, ok := extra[s]
		if !ok {
			code = uint32(len(d))
			d = append(d, s)
			extra[s] = code
		}
		codes[f] = code
	}
	return codes, d
}
