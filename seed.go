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

func seedPageviews() []*models.Event {
	var pageviews []*models.Event

	pathnames := []string{"/", "/dashboard", "/sites", "/dashboard/settings/general", "/share/dashboard", "/register", "/docs"}
	referrers := []string{"", "bing.com", "google.com", "github.com", "twitter.com", "linkedin.com",
		"duckduckgo.com", "reddit.com", "chat.openai.com"}
	referrerPathnames := []string{"/", "/about", "/contact", "/pricing", "/blog", "/blog/1", "/blog/2", "/blog/3", "/blog/4", "/blog/5"}
	browsers := []string{"Chrome", "Firefox", "Safari", "Edge", "Opera", "Brave", "Vivaldi", "Yandex", "Samsung Internet", "UC Browser", "QQ Browser", "Maxthon", "Sogou Explorer", "2345 Explorer", "TheWorld", "Xiaomi Browser", "Wechat", "Weibo", "Sleipnir", "Avant", "Green Browser", "Sleipnir", "Avant", "Green Browser"}
	devices := []string{"desktop", "mobile", "tablet", "laptop"}
	os := []string{"Windows", "macOS", "Linux", "iOS", "Android"}
	countries := []string{"United States", "Canada", "United Kingdom", "Australia", "Germany", "France", "Japan", "China", "India", "Brazil", "Mexico", "Argentina", "Chile", "South Africa", "Egypt", "Nigeria", "Kenya", "Uganda", "Tanzania", "Zambia", "Zimbabwe"}
	cities := []string{"New York", "Los Angeles", "Chicago", "Houston", "Miami", "San Francisco", "Seattle", "Toronto", "London", "Paris", "Berlin", "Tokyo", "Sydney", "Mumbai", "Delhi", "Beijing", "Shanghai", "Cape Town", "Johannesburg", "Nairobi", "Lagos", "Abuja", "Kampala", "Dar es Salaam", "Lusaka", "Harare"}

	utmMediums := []string{"cpc", "cpm", "cpa", "email", "display", "social", "referral"}
	utmSources := []string{"google", "bing", "facebook", "twitter", "linkedin", "reddit", "instagram", "pinterest", "youtube", "snapchat", "tiktok", "whatsapp", "telegram", "messenger", "slack", "zoom", "teams", "skype", "whatsapp", "telegram", "messenger", "slack", "zoom", "teams", "skype"}
	utmCampaigns := []string{"campaign1", "campaign2", "campaign3", "campaign4", "campaign5"}
	utmContents := []string{"content1", "content2", "content3", "content4", "content5"}
	utmTerms := []string{"term1", "term2", "term3", "term4", "term5"}

	days := 30

	var uniqueUserIDs []duckdb.UUID
	for i := 0; i < 1000*days; i++ {
		uniqueUserIDs = append(uniqueUserIDs, duckdb.UUID(uuid.New()))
	}

	for i := 0; i < days; i++ {
		randInt := rand.Intn(1_000) + 300
		for j := 0; j < randInt; j++ {
			pageviews = append(pageviews, &models.Event{
				EventType:        "pageview",
				UserID:           uniqueUserIDs[rand.Intn(len(uniqueUserIDs))],
				SiteID:           "site_id",
				Timestamp:        time.Now().Add(-time.Duration(i) * 24 * time.Hour),
				Pathname:         pathnames[rand.Intn(len(pathnames))],
				Hostname:         "example.com",
				UTMMedium:        utmMediums[rand.Intn(len(utmMediums))],
				UTMSource:        utmSources[rand.Intn(len(utmSources))],
				UTMCampaign:      utmCampaigns[rand.Intn(len(utmCampaigns))],
				UTMContent:       utmContents[rand.Intn(len(utmContents))],
				UTMTerm:          utmTerms[rand.Intn(len(utmTerms))],
				OS:               os[rand.Intn(len(os))],
				OSVersion:        "os_version",
				Browser:          browsers[rand.Intn(len(browsers))],
				BrowserVersion:   "browser_version",
				ScreenType:       devices[rand.Intn(len(devices))],
				Properties:       "",
				Country:          countries[rand.Intn(len(countries))],
				City:             cities[rand.Intn(len(cities))],
				ReferrerHostname: referrers[rand.Intn(len(referrers))],
				ReferrerPathname: referrerPathnames[rand.Intn(len(referrerPathnames))],
			})
		}
	}

	otherEventTypes := []string{"Logged in", "Affiliate", "Logged out", "Registration", "Member invited", "Resent registration email"}
	for _, eventType := range otherEventTypes {
		numEvents := rand.Intn(21) + 190
		for i := 0; i < numEvents; i++ {
			daysAgo := rand.Intn(days)
			pageviews = append(pageviews, &models.Event{
				EventType:        eventType,
				UserID:           uniqueUserIDs[rand.Intn(len(uniqueUserIDs))],
				SiteID:           "site_id",
				Timestamp:        time.Now().Add(-time.Duration(daysAgo) * 24 * time.Hour),
				Pathname:         pathnames[rand.Intn(len(pathnames))],
				Hostname:         "example.com",
				UTMMedium:        utmMediums[rand.Intn(len(utmMediums))],
				UTMSource:        utmSources[rand.Intn(len(utmSources))],
				UTMCampaign:      utmCampaigns[rand.Intn(len(utmCampaigns))],
				UTMContent:       utmContents[rand.Intn(len(utmContents))],
				UTMTerm:          utmTerms[rand.Intn(len(utmTerms))],
				OS:               os[rand.Intn(len(os))],
				OSVersion:        "os_version",
				Browser:          browsers[rand.Intn(len(browsers))],
				BrowserVersion:   "browser_version",
				ScreenType:       devices[rand.Intn(len(devices))],
				Properties:       "",
				Country:          countries[rand.Intn(len(countries))],
				City:             cities[rand.Intn(len(cities))],
				ReferrerHostname: referrers[rand.Intn(len(referrers))],
				ReferrerPathname: referrerPathnames[rand.Intn(len(referrerPathnames))],
			})
		}
	}

	return pageviews
}

func seedSessions(events []*models.Event) []*models.Session {
	var sessions []*models.Session

	for _, event := range events {
		session := &models.Session{
			SessionID:      duckdb.UUID(uuid.New()),
			Hostname:       event.Hostname,
			Duration:       uint32(rand.Intn(500)),
			Start:          event.Timestamp,
			Pageviews:      uint32(rand.Intn(10)),
			IsBounce:       rand.Intn(10) > 3,
			EntryPage:      event.Pathname,
			ExitPage:       event.Pathname,
			SiteID:         event.SiteID,
			UserID:         event.UserID,
			Country:        event.Country,
			City:           event.City,
			ScreenType:     event.ScreenType,
			UTMMedium:      event.UTMMedium,
			UTMSource:      event.UTMSource,
			UTMCampaign:    event.UTMCampaign,
			UTMContent:     event.UTMContent,
			UTMTerm:        event.UTMTerm,
			OS:             event.OS,
			OSVersion:      event.OSVersion,
			Browser:        event.Browser,
			BrowserVersion: event.BrowserVersion,
		}
		sessions = append(sessions, session)
		event.SessionID = session.SessionID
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

	pageviewAppender, err := duckdb.NewAppenderFromConn(conn, "", "events")
	if err != nil {
		return err
	}

	for _, pageview := range newPageviews {
		err := pageviewAppender.AppendRow(
			pageview.EventType, pageview.UserID, pageview.SiteID, pageview.SessionID, pageview.Timestamp, pageview.Pathname, pageview.Hostname,
			pageview.Country, pageview.City, pageview.ReferrerHostname, pageview.ReferrerPathname, pageview.OS, pageview.OSVersion,
			pageview.Browser, pageview.BrowserVersion, pageview.ScreenType, pageview.Properties, pageview.UTMMedium, pageview.UTMSource,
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
