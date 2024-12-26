package migrate

import (
	"github.com/jmoiron/sqlx"
)

func MigrateDuckDB(db *sqlx.DB) error {
	queries := []string{
		// TODO: do we need event_id?
		`CREATE TABLE IF NOT EXISTS events (
			event_type STRING,        -- 'pageview', 'click', 'custom', etc.
			user_id UUID,
			site_id STRING,
			session_id UUID,
			timestamp TIMESTAMP,

			-- Common properties
			pathname STRING,
			hostname STRING,
			country STRING,
			city STRING,

			-- Optional: frequently queried event-specific columns
			referrer_hostname STRING, -- Specific to pageviews
			referrer_pathname STRING,  -- Specific to pageviews

			-- Device info
			os STRING,
			os_version STRING,
			browser STRING,
			browser_version STRING,
			screen_type STRING,

			-- Event specific data
			properties JSON,           -- Store event-specific attributes

			-- UTM parameters
			utm_medium STRING,
			utm_source STRING,
			utm_campaign STRING,
			utm_content STRING,
			utm_term STRING
		)`,
		`CREATE INDEX IF NOT EXISTS idx_events_type_timestamp ON events(event_type, timestamp);`,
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
			session_id UUID,
			hostname VARCHAR,
			duration UINTEGER,
			start TIMESTAMP,
			pageviews UINTEGER,
			is_bounce BOOLEAN,
			entry_page VARCHAR,
			exit_page VARCHAR,
			site_id VARCHAR,
			user_id UUID,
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

func MigrateSQLiteDB(db *sqlx.DB) error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY,
			email TEXT NOT NULL UNIQUE,
			password TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			token TEXT PRIMARY KEY,
			user_id INTEGER NOT NULL,
			created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		)`,
		`CREATE TABLE IF NOT EXISTS websites (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			url TEXT NOT NULL,
			user_id INTEGER NOT NULL,
			created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}

func MigrateCacheDB(db *sqlx.DB) error {
	// @TODO: maybe blobs can be faster and smaller on disk
	queries := []string{
		`CREATE TABLE IF NOT EXISTS user_cache (
			hash TEXT PRIMARY KEY,
			uuid TEXT NOT NULL,
			delete_at TIMESTAMP NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS sessions_cache (
			user_id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			delete_at TIMESTAMP NOT NULL
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}
