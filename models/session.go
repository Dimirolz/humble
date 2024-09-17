package models

import (
	"bytes"
	"database/sql"
	"encoding/binary"
	"math/rand"
	"time"
)

// @TODO: should we move shared fields (between pageview/sessions/events) to another struct?

type Session struct {
	IsUpdated bool
	Hostname  string
	SessionID uint32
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
	UserID         int64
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

func createUpdatedSession(sessionID uint32, pageview *Pageview) (*Session, error) {
	// @TODO: which other fields do we need to have there?
	// feels like it should be another struct, to not merge the data
	return &Session{
		IsUpdated:         true,
		SessionID:         sessionID,
		PageviewTimestamp: pageview.Timestamp,
		IsBounce:          false,
		ExitPage:          pageview.Pathname,
	}, nil
}

func createSessionFromPageview(pageview *Pageview) (*Session, error) {
	// @NOTE: btw duckdb supports UUIDs, so we can use them
	// it can be better for randomness
	sessionID := rand.Uint32()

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
	}, nil
}

func int64ToBytes(num int64) []byte {
	buf := new(bytes.Buffer)
	err := binary.Write(buf, binary.LittleEndian, num)
	if err != nil {
		panic(err) // @TODO: handle error appropriately in production code
	}
	return buf.Bytes()
}

func uint32ToBytes(num uint32) []byte {
	buf := new(bytes.Buffer)
	err := binary.Write(buf, binary.LittleEndian, num)
	if err != nil {
		panic(err) // handle error appropriately in production code
	}
	return buf.Bytes()
}

func searchSessionInCache(userID int64, cache *sql.DB) (uint32, error) {
	var sessionID uint32
	// err := cache.View(func(txn *badger.Txn) error {
	// 	item, err := txn.Get(int64ToBytes(userID))
	// 	if err != nil {
	// 		return err
	// 	}
	// 	buffer, err := item.ValueCopy(nil)
	// 	if err != nil {
	// 		return err
	// 	}
	// 	sessionID = binary.LittleEndian.Uint32(buffer)
	// 	return nil
	// })

	// if err != nil {
	// 	return 0, err
	// }

	return sessionID, nil
}

func updateOrCreateSession(pageview *Pageview, cache *sql.DB) (*Session, error) {
	// sessionID, err := searchSessionInCache(pageview.UserID, cache)
	var session *Session
	// if err != nil {
	// 	session, err = createSessionFromPageview(pageview)
	// 	if err != nil {
	// 		return nil, err
	// 	}
	// 	err := cache.Update(func(txn *badger.Txn) error {
	// 		e := badger.NewEntry(int64ToBytes(pageview.UserID), uint32ToBytes(session.SessionID)).WithTTL(time.Minute * 30)
	// 		err := txn.SetEntry(e)
	// 		return err
	// 	})

	// 	if err != nil {
	// 		panic(err)
	// 	}
	// } else {
	// 	session, err = createUpdatedSession(sessionID, pageview)
	// 	if err != nil {
	// 		return nil, err
	// 	}

	// 	err := cache.Update(func(txn *badger.Txn) error {
	// 		e := badger.NewEntry(int64ToBytes(pageview.UserID), uint32ToBytes(sessionID)).WithTTL(time.Minute * 30)
	// 		err := txn.SetEntry(e)
	// 		return err
	// 	})

	// 	if err != nil {
	// 		panic(err)
	// 	}
	// }

	return session, nil
}
