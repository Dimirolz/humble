package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"time"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/handlers"
	"github.com/Dimirolz/humble/models"
	"github.com/Dimirolz/humble/services"
	"github.com/marcboeker/go-duckdb"
	_ "github.com/mattn/go-sqlite3"
	"github.com/oschwald/geoip2-golang"
)

// @TODO: api versioning think about it
func main() {
	sqliteDB, err := sql.Open("sqlite3", "sqlite.db")
	if err != nil {
		log.Fatal(err)
	}

	err = migrateSQLiteDB(sqliteDB)
	if err != nil {
		log.Fatal(err)
	}

	// @TODO: continue there. fly fails to run the file

	// pathToGeoDB := "/usr/local/share/dbip-city.mmdb"
	pathToGeoDB := "dbip-city.mmdb"
	geoDB, err := geoip2.Open(pathToGeoDB)
	if err != nil {
		log.Fatal(err)
	}
	defer geoDB.Close()

	connector, err := duckdb.NewConnector("duckdb.db", nil)
	if err != nil {
		panic(err)
	}

	conn, err := connector.Connect(context.Background())
	if err != nil {
		panic(err)
	}
	defer conn.Close()

	db := sql.OpenDB(connector)
	defer db.Close()

	err = migrateDuckDB(db)
	if err != nil {
		panic(err)
	}

	// @NOTE: for dev
	// err = seedDuckDB(conn)
	// if err != nil {
	// 	panic(err)
	// }

	buffer := buffer.NewBuffer(conn, db)
	mux := http.NewServeMux()

	ingestHandler := handlers.NewIngestHandler(db, geoDB, buffer)
	authHandler := handlers.NewAuthHandler(sqliteDB)
	analyticsService := services.NewAnalyticsService(db)
	dashboardHandler := handlers.NewDashboardHandler(analyticsService)

	// Define your routes
	mux.HandleFunc("POST /api/hit", ingestHandler.HandleIngest)
	mux.HandleFunc("GET /api/users", authHandler.HandleUsers)
	mux.HandleFunc("POST /api/users", authHandler.HandleCreateUser)
	mux.HandleFunc("GET /api/pages", dashboardHandler.HandlePages)
	mux.HandleFunc("GET /api/locations", dashboardHandler.HandleLocations)
	mux.HandleFunc("GET /api/devices", dashboardHandler.HandleDevices)
	mux.HandleFunc("GET /api/top-stats", dashboardHandler.HandleTopStats)

	// Create the CORS middleware
	corsMiddleware := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

			if r.Method == "OPTIONS" {
				w.WriteHeader(http.StatusOK)
				return
			}

			next.ServeHTTP(w, r)
		})
	}

	// Wrap the entire mux with the CORS middleware
	corsHandler := corsMiddleware(mux)

	fmt.Println("Server is running on port 8080")
	err = http.ListenAndServe(":8080", corsHandler)
	if err != nil {
		log.Fatal(err)
	}
}

func migrateSQLiteDB(db *sql.DB) error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY,
			username TEXT NOT NULL,
			email TEXT NOT NULL UNIQUE,
			password TEXT NOT NULL
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}

func migrateDuckDB(db *sql.DB) error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS pageviews (
			user_id INT64,
			site_id VARCHAR,
			session_id UINTEGER,
			timestamp TIMESTAMP,
			pathname VARCHAR,
			hostname VARCHAR,
			country VARCHAR,
			city VARCHAR,
			referrer_hostname VARCHAR,
			referrer_pathname VARCHAR,
			os VARCHAR,
			os_version VARCHAR,
			browser VARCHAR,
			browser_version VARCHAR,
			screen_type VARCHAR,
			utm_medium VARCHAR,
			utm_source VARCHAR,
			utm_campaign VARCHAR,
			utm_content VARCHAR,
			utm_term VARCHAR
		)`,
		// @TODO: i should bench it somehow
		// size of db
		// query speedup
		// @NOTE: do not feel any difference. should debug with EXPLAIN
		// `CREATE INDEX IF NOT EXISTS pageviews_user_ids ON pageviews (user_id)`,
		// `CREATE INDEX IF NOT EXISTS pageviews_timestamp ON pageviews (timestamp)`,
		// @NOTE2: Can't win anything with those indexes. Feels like default zonemaps are good enough already
		// @TODO: start => created_at
		// `CREATE INDEX idx_date_trunc_day_timestamp ON pageviews (date_trunc('day', timestamp))`,
		`CREATE TABLE IF NOT EXISTS sessions (
			session_id UINTEGER,
			hostname VARCHAR,
			duration UINTEGER,
			start TIMESTAMP,
			pageviews UINTEGER,
			is_bounce BOOLEAN,
			entry_page VARCHAR,
			exit_page VARCHAR,
			site_id VARCHAR,
			user_id INT64,
			country VARCHAR,
			city VARCHAR,
			screen_type VARCHAR,
			utm_medium VARCHAR,
			utm_source VARCHAR,
			utm_campaign VARCHAR,
			utm_content VARCHAR,
			utm_term VARCHAR,
			os VARCHAR,
			os_version VARCHAR,
			browser VARCHAR,
			browser_version VARCHAR
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}

func seedPageviews() []*models.Pageview {
	var pageviews []*models.Pageview

	pathnames := []string{"/", "/about", "/contact", "/pricing", "/blog", "/blog/1", "/blog/2", "/blog/3", "/blog/4", "/blog/5"}
	referrers := []string{"", "example.com", "google.com", "facebook.com", "twitter.com", "linkedin.com"}
	referrerPathnames := []string{"/", "/about", "/contact", "/pricing", "/blog", "/blog/1", "/blog/2", "/blog/3", "/blog/4", "/blog/5"}

	days := 30

	var uniqueUserIDs []int64
	for i := 0; i < 1000*days; i++ {
		uniqueUserIDs = append(uniqueUserIDs, int64(i))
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
			SessionID:      rand.Uint32(),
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

func seedDuckDB(conn driver.Conn) error {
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
