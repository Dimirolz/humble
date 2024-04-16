package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	_ "github.com/marcboeker/go-duckdb"
)

func main() {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		panic(err)
	}
	defer db.Close()

	err = migrateDuckDB(db)
	if err != nil {
		panic(err)
	}

	mux := http.NewServeMux()

	// @TODO: move to separate controller
	mux.HandleFunc("GET /api/hit", func(w http.ResponseWriter, r *http.Request) {

		start := time.Now()
		query := `INSERT INTO pageviews (user_id, site_id, session_id, timestamp, pathname, hostname, title, language, country, city, referrer_hostname, referrer_pathname, referrer_icon, os, os_version, browser, browser_version, screen_type, utm_medium, utm_source, utm_campaign, utm_content, utm_term) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		_, err := db.Exec(query, "userID", "siteID", "sessionID", time.Now(), "pathname", "hostname", "title", "language", "country", "city", "referrerHostname", "referrerPathname", "referrerIcon", "os", "osVersion", "browser", "browserVersion", "screenType", "utmMedium", "utmSource", "utmCampaign", "utmContent", "utmTerm")
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		elapsed := time.Since(start)
		fmt.Printf("Insert took %s\n", elapsed)

		start = time.Now()
		rows, err := db.Query(`SELECT user_id, site_id, session_id, timestamp, pathname, hostname, title, language, country, city, referrer_hostname, referrer_pathname, referrer_icon, os, os_version, browser, browser_version, screen_type, utm_medium, utm_source, utm_campaign, utm_content, utm_term FROM pageviews`)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		defer rows.Close()

		elapsed = time.Since(start)
		fmt.Printf("Query took %s\n", elapsed)

		var pageviews []map[string]interface{}
		for rows.Next() {
			var (
				userID, siteID, sessionID, pathname, hostname, title, language, country, city, referrerHostname, referrerPathname, referrerIcon, os, osVersion, browser, browserVersion, screenType, utmMedium, utmSource, utmCampaign, utmContent, utmTerm string
				timestamp                                                                                                                                                                                                                                   time.Time
			)
			err = rows.Scan(&userID, &siteID, &sessionID, &timestamp, &pathname, &hostname, &title, &language, &country, &city, &referrerHostname, &referrerPathname, &referrerIcon, &os, &osVersion, &browser, &browserVersion, &screenType, &utmMedium, &utmSource, &utmCampaign, &utmContent, &utmTerm)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			pageviews = append(pageviews, map[string]interface{}{
				"user_id":           userID,
				"site_id":           siteID,
				"session_id":        sessionID,
				"timestamp":         timestamp,
				"pathname":          pathname,
				"hostname":          hostname,
				"title":             title,
				"language":          language,
				"country":           country,
				"city":              city,
				"referrer_hostname": referrerHostname,
				"referrer_pathname": referrerPathname,
				"referrer_icon":     referrerIcon,
				"os":                os,
				"os_version":        osVersion,
				"browser":           browser,
				"browser_version":   browserVersion,
				"screen_type":       screenType,
				"utm_medium":        utmMedium,
				"utm_source":        utmSource,
				"utm_campaign":      utmCampaign,
				"utm_content":       utmContent,
				"utm_term":          utmTerm,
			})
		}
		if err = rows.Err(); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		response, err := json.Marshal(pageviews)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Write(response)

	})

	mux.HandleFunc("GET /api/update", func(w http.ResponseWriter, r *http.Request) {

		start := time.Now()
		query := `UPDATE pageviews SET 
			user_id = $1, 
			WHERE user_id = 'userID'`

		_, err = db.Exec(query, "blah")
		elapsed := time.Since(start)
		fmt.Printf("Update took %s\n", elapsed)

		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		w.WriteHeader(http.StatusOK)
		w.Write([]byte("Pageviews updated successfully"))
	})

	fmt.Println("Server is running on port 8080")
	http.ListenAndServe(":8080", mux)
}

func migrateDuckDB(db *sql.DB) error {
	tables := []string{
		`CREATE TABLE IF NOT EXISTS pageviews (
			user_id VARCHAR,
			site_id VARCHAR,
			session_id VARCHAR,
			timestamp TIMESTAMP,
			pathname VARCHAR,
			hostname VARCHAR,
			title VARCHAR,
			language VARCHAR,
			country VARCHAR,
			city VARCHAR,
			referrer_hostname VARCHAR,
			referrer_pathname VARCHAR,
			referrer_icon VARCHAR,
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
		`CREATE TABLE IF NOT EXISTS sessions (
			hostname VARCHAR,
			duration INTEGER,
			pageviews INTEGER,
			is_bounce BOOLEAN,
			entry_page VARCHAR,
			exit_page VARCHAR,
			site_id VARCHAR,
			user_id VARCHAR,
			language VARCHAR,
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

	for _, table := range tables {
		if _, err := db.Exec(table); err != nil {
			return err
		}
	}

	return nil
}
