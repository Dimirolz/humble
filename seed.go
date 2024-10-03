package main

import (
	"database/sql/driver"
	"fmt"
	"time"

	"github.com/Dimirolz/humble/models"
	"github.com/google/uuid"
	"github.com/marcboeker/go-duckdb"
	"golang.org/x/exp/rand"
)

func seedPageviews() []*models.Pageview {
	var pageviews []*models.Pageview

	pathnames := []string{"/", "/about", "/contact", "/pricing", "/blog", "/blog/1", "/blog/2", "/blog/3", "/blog/4", "/blog/5"}
	referrers := []string{"", "example.com", "google.com", "facebook.com", "twitter.com", "linkedin.com"}
	referrerPathnames := []string{"/", "/about", "/contact", "/pricing", "/blog", "/blog/1", "/blog/2", "/blog/3", "/blog/4", "/blog/5"}

	days := 30

	var uniqueUserIDs []duckdb.UUID
	for i := 0; i < 1000*days; i++ {
		uniqueUserIDs = append(uniqueUserIDs, duckdb.UUID(uuid.New()))
	}

	for i := 0; i < days; i++ {
		randInt := rand.Intn(1_000) + 300
		for j := 0; j < randInt; j++ {
			pageviews = append(pageviews, &models.Pageview{
				UserID:           uniqueUserIDs[rand.Intn(len(uniqueUserIDs))],
				SiteID:           "site_id",
				Timestamp:        time.Now().Add(-time.Duration(i) * 24 * time.Hour),
				Pathname:         pathnames[rand.Intn(len(pathnames))],
				Hostname:         "example.com",
				UTMMedium:        "utm_medium",
				UTMSource:        "utm_source",
				UTMCampaign:      "utm_campaign",
				UTMContent:       "utm_content",
				UTMTerm:          "utm_term",
				OS:               "os",
				OSVersion:        "os_version",
				Browser:          "browser",
				BrowserVersion:   "browser_version",
				ScreenType:       "screen_type",
				Country:          "country",
				City:             "city",
				ReferrerHostname: referrers[rand.Intn(len(referrers))],
				ReferrerPathname: referrerPathnames[rand.Intn(len(referrerPathnames))],
			})
		}
	}

	return pageviews
}

func seedSessions(pageviews []*models.Pageview) []*models.Session {
	var sessions []*models.Session

	for _, pageview := range pageviews {
		session := &models.Session{
			SessionID:      duckdb.UUID(uuid.New()),
			Hostname:       pageview.Hostname,
			Duration:       uint32(rand.Intn(500)),
			Start:          pageview.Timestamp,
			Pageviews:      uint32(rand.Intn(10)),
			IsBounce:       rand.Intn(10) > 3,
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
		sessions = append(sessions, session)
		pageview.SessionID = session.SessionID
	}

	return sessions
}

func SeedDuckDB(conn driver.Conn) error {
	start := time.Now()

	newPageviews := seedPageviews()
	newSessions := seedSessions(newPageviews)

	sessionAppender, err := duckdb.NewAppenderFromConn(conn, "", "sessions")
	if err != nil {
		return err
	}

	for _, session := range newSessions {
		err := sessionAppender.AppendRow(
			session.SessionID, session.Hostname, session.Duration, session.Start, session.Pageviews, session.IsBounce, session.EntryPage, session.ExitPage,
			session.SiteID, session.UserID, session.Country, session.City, session.ScreenType, session.UTMMedium, session.UTMSource,
			session.UTMCampaign, session.UTMContent, session.UTMTerm, session.OS, session.OSVersion, session.Browser, session.BrowserVersion,
		)

		if err != nil {
			return err
		}
	}

	err = sessionAppender.Close()
	if err != nil {
		return err
	}

	pageviewAppender, err := duckdb.NewAppenderFromConn(conn, "", "pageviews")
	if err != nil {
		return err
	}

	for _, pageview := range newPageviews {
		err := pageviewAppender.AppendRow(
			pageview.UserID, pageview.SiteID, pageview.SessionID, pageview.Timestamp, pageview.Pathname, pageview.Hostname,
			pageview.Country, pageview.City, pageview.ReferrerHostname, pageview.ReferrerPathname, pageview.OS, pageview.OSVersion,
			pageview.Browser, pageview.BrowserVersion, pageview.ScreenType, pageview.UTMMedium, pageview.UTMSource,
			pageview.UTMCampaign, pageview.UTMContent, pageview.UTMTerm,
		)

		if err != nil {
			panic(err)
		}
	}

	err = pageviewAppender.Close()
	if err != nil {
		return err
	}

	fmt.Println("flush new seed", len(newPageviews), len(newSessions), time.Since(start))

	return nil
}
