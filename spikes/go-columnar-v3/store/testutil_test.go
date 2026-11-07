package store

import (
	"fmt"
	"math/rand/v2"
	"sort"
	"testing"
	"time"
)

func openT(t *testing.T, dir string, o Options) *Store {
	t.Helper()
	s, err := Open(dir, o)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// tinyEvents are adversarial on time boundaries but small.
func tinyEvents(r *rand.Rand, n int, site string, base int64) []Event {
	out := make([]Event, n)
	for i := range out {
		e := &out[i]
		e.Site = site
		e.TS = base + r.Int64N(3*dayUS)
		e.User[0] = byte(r.IntN(8))
		e.Type = uint8(r.IntN(5) / 4)
		e.Strs[DimPath] = fmt.Sprintf("/p%d", r.IntN(6))
		e.Strs[DimCountry] = []string{"", "US", "DE"}[r.IntN(3)]
		if e.Type == TypeCustom {
			e.Strs[DimEventName] = "signup"
		}
	}
	return out
}

func sortRows(rows []Row) {
	sort.Slice(rows, func(i, j int) bool { return rows[i].Key < rows[j].Key })
}

func mustLoc(name string) *time.Location {
	l, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return l
}
