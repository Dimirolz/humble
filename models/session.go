package models

import (
	"encoding/hex"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jmoiron/sqlx"
	"github.com/marcboeker/go-duckdb"
)

// @TODO: should we move shared fields (between pageview/sessions/events) to another struct?

type Session struct {
	IsUpdated bool
	Hostname  string
	SessionID duckdb.UUID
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
	UserID         duckdb.UUID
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
		SessionID:         duckdb.UUID(sessionID),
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
		SessionID:      duckdb.UUID(sessionID),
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

func searchSessionInCache(userID uuid.UUID, cache *sqlx.DB) uuid.UUID {
	var sessionID string

	row := cache.QueryRow("SELECT session_id FROM sessions_cache WHERE user_id = ?", userID.String())
	err := row.Scan(&sessionID)
	if err != nil {
		return uuid.Nil
	}

	sessionUUID, err := uuid.Parse(sessionID)
	if err != nil {
		return uuid.Nil
	}

	return sessionUUID
}

// @TODO: clean this mess. just for dev purposes
func ToString(uuid duckdb.UUID) string {
	var buf [36]byte
	encodeHex(buf[:], uuid)
	return string(buf[:])
}

func encodeHex(dst []byte, uuid duckdb.UUID) {
	hex.Encode(dst, uuid[:4])
	dst[8] = '-'
	hex.Encode(dst[9:13], uuid[4:6])
	dst[13] = '-'
	hex.Encode(dst[14:18], uuid[6:8])
	dst[18] = '-'
	hex.Encode(dst[19:23], uuid[8:10])
	dst[23] = '-'
	hex.Encode(dst[24:], uuid[10:])
}

func updateOrCreateSession(pageview *Pageview, cache *sqlx.DB) (*Session, error) {
	userID, err := uuid.Parse(ToString(pageview.UserID))
	if err != nil {
		fmt.Println("error parsing userID", err)
		return nil, err
	}
	sessionID := searchSessionInCache(userID, cache)

	var session *Session
	if sessionID == uuid.Nil {
		session = createSessionFromPageview(pageview)
		_, err := cache.Exec("INSERT INTO sessions_cache (user_id, session_id, delete_at) VALUES (?, ?, ?)", ToString(session.UserID), ToString(session.SessionID), time.Now().Add(time.Minute*30))
		if err != nil {
			fmt.Println("error inserting session in cache", err)
			return nil, err
		}
	} else {
		session = createUpdatedSession(sessionID, pageview)
		_, err := cache.Exec("UPDATE sessions_cache SET delete_at = ? WHERE user_id = ?", time.Now().Add(time.Minute*30), ToString(session.UserID))

		if err != nil {
			fmt.Println("error updating session in cache", err)
			panic(err)
		}
	}

	return session, nil
}
