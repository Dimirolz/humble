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
		// @NOTE: we should be carefull and do not read too much data - 8mb? MaxBytesReader?
		// @NOTE: we should wait some limited period of time while reading it - 15s? Context?
		// currently I will continue with this naive approach
		var bodyData map[string]any
		if err := json.NewDecoder(r.Body).Decode(&bodyData); err != nil {
			http.Error(w, "error decoding request body", http.StatusNotFound)
			return
		}
		// Steps:
		// 1. We ingest data from http.Request to a struct Request. Validate on the way
		// 2. We transform the Request to a struct Pageview. Validate on the way
		// 3. We put Pageview to the buffer
		w.Write([]byte("Hello, world!"))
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
