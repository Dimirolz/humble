package migrate

import "database/sql"

func MigrateDuckDB(db *sql.DB) error {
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

func MigrateSQLiteDB(db *sql.DB) error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY,
			email TEXT NOT NULL UNIQUE,
			password TEXT NOT NULL,
			refresh_token TEXT
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}

func MigrateCacheDB(db *sql.DB) error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS user_cache (
			hash INTEGER PRIMARY KEY,
			uuid TEXT NOT NULL,
			created_at TIMESTAMP NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS sessions_cache (
			user_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			delete_at TIMESTAMP NOT NULL,
			PRIMARY KEY (user_id, session_id)
		)`,
	}

	for _, query := range queries {
		if _, err := db.Exec(query); err != nil {
			return err
		}
	}

	return nil
}
