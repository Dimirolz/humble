package gen

import "testing"

// Session and user IDs must be unique across days and sites: a collision silently
// multiplies rows in the events-sessions join.
func TestIDsAndSessionsConsistent(t *testing.T) {
	sessions := map[UUID]Session{}
	pageviews := map[UUID]uint32{}
	lastUserDay := map[UUID]string{}
	err := Walk(1_000_000, Arrival, func(evs []Event, ss []Session) error {
		for _, s := range ss {
			if _, dup := sessions[s.SessionID]; dup {
				t.Fatalf("duplicate session id %x", s.SessionID)
			}
			sessions[s.SessionID] = s
			day := s.Start.Format("2006-01-02")
			if d, ok := lastUserDay[s.UserID]; ok && d != day {
				t.Fatalf("user id %x reused on %s and %s; it should rotate daily", s.UserID, d, day)
			}
			lastUserDay[s.UserID] = day
		}
		for i := range evs {
			pageviews[evs[i].SessionID]++
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for id, s := range sessions {
		if pageviews[id] != s.Pageviews {
			t.Fatalf("session %x: %d events, Pageviews=%d", id, pageviews[id], s.Pageviews)
		}
		if s.IsBounce != (s.Pageviews == 1) {
			t.Fatalf("session %x: IsBounce=%v with %d pageviews", id, s.IsBounce, s.Pageviews)
		}
	}
	t.Logf("%d sessions, %d users", len(sessions), len(lastUserDay))
}
