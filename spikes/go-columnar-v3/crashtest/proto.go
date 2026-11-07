// Package crashtest holds what the crash worker and its parent test share: an event is a pure
// function of its id, so the parent can check content, not just counts.
package crashtest

import (
	"fmt"
	"math/rand/v2"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

// Base is 2025-03-08 00:00 UTC: the 5-day range covers a US DST change.
const Base = int64(1741392000000000)
const Day = int64(86400_000_000)

// Sites: "doomed" is deleted repeatedly, "aged" has old days dropped.
var Sites = []string{"a", "b", "doomed", "aged"}

// Event is the event with this id. ids encode nothing else that the check relies on.
func Event(id uint64, site string, oldDay bool) store.Event {
	r := rand.New(rand.NewPCG(id, 42))
	e := store.Event{Site: site}
	if oldDay {
		e.TS = Base + r.Int64N(Day)
	} else {
		e.TS = Base + Day + r.Int64N(4*Day)
	}
	e.User[0] = byte(r.IntN(16))
	e.User[1] = byte(r.IntN(4))
	if r.IntN(3) == 0 {
		e.Stable[0] = 1 + byte(r.IntN(9))
	}
	e.Type = uint8(r.IntN(8) / 7)
	e.Strs[store.DimPath] = ID(id)
	e.Strs[store.DimCountry] = []string{"US", "DE", ""}[r.IntN(3)]
	if e.Type == store.TypeCustom {
		e.Strs[store.DimEventName] = "signup"
		e.Strs[store.DimProps] = fmt.Sprintf(`{"plan":"p%d"}`, r.IntN(3))
	}
	return e
}

// ID is the path that identifies an event.
func ID(id uint64) string { return fmt.Sprintf("/e/%d", id) }

// Dropped site-ops protocol lines written by the worker, one per line, flushed by a direct write:
//
//	A <site> <old 0|1> <id> <id>...   these events were acknowledged
//	I <site> <before-day>             about to delete (0 = whole site)
//	D <site> <before-day>             delete acknowledged
const (
	OpDelete = "whole"
)

// FirstKeptDay is the day DropBefore keeps for site aged.
var FirstKeptDay = store.DayOf(Base + Day)
