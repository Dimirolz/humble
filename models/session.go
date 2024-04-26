package models

import (
	"math/rand"
	"time"

	badger "github.com/dgraph-io/badger/v4"
)

// @TODO: should we move shared fields (between pageview/sessions/events) to another struct?

type Session struct {
	Hostname  string
	SessionID uint32
	// @NOTE: how we are calculating duration?
	Duration int32
	// @NOTE: do we need counting pageviews inside session?
	Pageviews      int32
	IsBounce       bool
	EntryPage      string
	ExitPage       string
	SiteID         string
	UserID         int64
	Country        string
	City           string
	ScreenType     string
	UTMMedium      string
	UTMSource      string
	UTMCampaign    string
	UTMContent     string
	UTMTerm        string
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
}

func createSectionFromPageview(pageview *Pageview) (*Session, error) {
	// @NOTE: btw duckdb supports UUIDs, so we can use them
	sessionID := rand.Uint32()

	// @TODO: should we add to the buffer there. or bubble it to the pageview?
	// nah. not there
	return &Session{
		Hostname:       pageview.Hostname,
		SessionID:      sessionID,
		Duration:       0,
		Pageviews:      1,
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

func searchSessionInCache(userID int64, cache *badger.DB) *Session {
	err := cache.View(func(txn *badger.Txn) error {
		item, err := txn.Get([]byte(userID))
		if err != nil {
			return nil, err
		}
		return item
	})
	if err != nil {
		return nil, err
	}
	return nil
}

func updateOrCreateSession(pageview *Pageview, cache *badger.DB) (*Session, error) {
	session := searchSessionInCache(pageview.UserID, cache)
	if session == nil {
		var err error
		session, err = createSectionFromPageview(pageview)
		err = cache.Update(func(txn *badger.Txn) error {
			e := badger.NewEntry([]byte("answer"), []byte("42")).WithTTL(time.Hour)
			err := txn.SetEntry(e)
			return err
		})
		if err != nil {
			return nil, err
		}
	}

	return session, nil
}
