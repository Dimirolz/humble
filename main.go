package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"

	"github.com/Dimriolz/humble/buffer"
	"github.com/Dimriolz/humble/models"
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

	buffer := buffer.NewBuffer(db)
	mux := http.NewServeMux()

	// @TODO: move to separate controller
	mux.HandleFunc("POST /api/hit", func(w http.ResponseWriter, r *http.Request) {
		// @NOTE: we should be carefull and do not read too much data - 8mb? MaxBytesReader?
		// @NOTE: we should wait some limited period of time while reading it - 15s? Context?
		// currently I will continue with this naive approach
		var bodyData map[string]any
		if err := json.NewDecoder(r.Body).Decode(&bodyData); err != nil {
			http.Error(w, "error decoding request body", http.StatusNotFound)
			return
		}

		request, err := models.NewRequest(r, bodyData)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		pageview, err := models.NewPageview(request)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		buffer.AddPageview(pageview)

		// Steps:
		// 1. We ingest data from http.Request to a struct Request. Validate on the way +-
		// 2. We transform the Request to a struct Pageview. Validate on the way +-
		// 3. We put Pageview to the buffer -
		w.Write([]byte("Hello, world!"))
	})

	mux.HandleFunc("/api/pageviews", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		rows, err := db.Query("SELECT * FROM pageviews")
		if err != nil {
			http.Error(w, "Failed to fetch pageviews", http.StatusInternalServerError)
			log.Fatal(err)
			return
		}
		defer rows.Close()

		var pageviews []models.Pageview
		for rows.Next() {
			var pv models.Pageview
			err = rows.Scan(&pv.UserID, &pv.SiteID, &pv.SessionID, &pv.Timestamp, &pv.Pathname, &pv.Hostname,
				&pv.Country, &pv.City, &pv.ReferrerHostname, &pv.ReferrerPathname, &pv.OS, &pv.OSVersion,
				&pv.Browser, &pv.BrowserVersion, &pv.ScreenType, &pv.UTMMedium, &pv.UTMSource,
				&pv.UTMCampaign, &pv.UTMContent, &pv.UTMTerm)
			if err != nil {
				http.Error(w, "Failed to parse pageviews", http.StatusInternalServerError)
				log.Fatal(err)
				return
			}
			pageviews = append(pageviews, pv)
		}

		if err = rows.Err(); err != nil {
			http.Error(w, "Failed during rows iteration", http.StatusInternalServerError)
			return
		}

		responseData, err := json.Marshal(pageviews)
		if err != nil {
			http.Error(w, "Failed to marshal pageviews", http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Write(responseData)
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
