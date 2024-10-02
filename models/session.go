package models

import (
	"database/sql"
	"time"

	"github.com/google/uuid"
)

// @TODO: should we move shared fields (between pageview/sessions/events) to another struct?

type Session struct {
	IsUpdated bool
	Hostname  string
	SessionID uuid.UUID
	// @NOTE: how we are calculating duration?
	Duration uint32
	// @TODO: not sure where it should be. i want to calc duration in db, not in code
	PageviewTimestamp time.Time
	Start             time.Time
	// @NOTE: do we need counting pageviews inside session?
	Pageviews      uint32
	IsBounce       bool
	EntryPage      string
	ExitPage       string
	SiteID         string
	UserID         uuid.UUID
	Country        string
	City           string
	UTMMedium      string
	UTMSource      string
	UTMCampaign    string
	UTMContent     string
	UTMTerm        string
	ScreenType     string
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
}

func createUpdatedSession(sessionID uuid.UUID, pageview *Pageview) *Session {
	// @TODO: which other fields do we need to have there?
	// feels like it should be another struct, to not merge the data
	return &Session{
		IsUpdated:         true,
		SessionID:         sessionID,
		PageviewTimestamp: pageview.Timestamp,
		IsBounce:          false,
		ExitPage:          pageview.Pathname,
	}
}

func createSessionFromPageview(pageview *Pageview) *Session {
	sessionID := uuid.New()

	// @TODO: should we add to the buffer there. or bubble it to the pageview?
	// nah. not there
	return &Session{
		IsUpdated:      false,
		Hostname:       pageview.Hostname,
		SessionID:      sessionID,
		Duration:       0,
		Pageviews:      1,
		Start:          pageview.Timestamp,
		IsBounce:       true,
		EntryPage:      pageview.Pathname,
		ExitPage:       pageview.Pathname,
		SiteID:         pageview.SiteID,
		UserID:         pageview.UserID,
		Country:        pageview.Country,
		City:           pageview.City,
		ScreenType:     pageview.ScreenType,
		UTMMedium:      pageview.UTMMedium,
		UTMSource:      pageview.UTMSource,
		UTMCampaign:    pageview.UTMCampaign,
		UTMContent:     pageview.UTMContent,
		UTMTerm:        pageview.UTMTerm,
		OS:             pageview.OS,
		OSVersion:      pageview.OSVersion,
		Browser:        pageview.Browser,
		BrowserVersion: pageview.BrowserVersion,
	}
}

func searchSessionInCache(userID uuid.UUID, cache *sql.DB) (uuid.UUID, error) {
	var sessionID string

	row := cache.QueryRow("SELECT session_id FROM sessions_cache WHERE user_id = ?", userID.String())
	err := row.Scan(&sessionID)
	if err != nil {
		return uuid.Nil, err
	}

	sessionUUID, err := uuid.Parse(sessionID)
	if err != nil {
		return uuid.Nil, nil
	}

	return sessionUUID, nil
}

func updateOrCreateSession(pageview *Pageview, cache *sql.DB) (*Session, error) {
	sessionID, err := searchSessionInCache(pageview.UserID, cache)
	if err != nil {
		return nil, err
	}

	var session *Session
	if sessionID == uuid.Nil {
		session = createSessionFromPageview(pageview)
		_, err := cache.Exec("INSERT INTO sessions_cache (user_id, session_id, delete_at) VALUES (?, ?, ?)", session.UserID, session.SessionID, time.Now().Add(time.Minute*30))
		if err != nil {
			return nil, err
		}
	} else {
		session = createUpdatedSession(sessionID, pageview)
		_, err := cache.Exec("UPDATE sessions_cache SET delete_at = ? WHERE user_id = ?", time.Now().Add(time.Minute*30), session.UserID)

		if err != nil {
			panic(err)
		}
	}

	return session, nil
}
