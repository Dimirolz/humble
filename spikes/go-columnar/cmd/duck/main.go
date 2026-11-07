// duck runs the benchmark phases against DuckDB with humble's schema and SQL, plus
// the site_id predicate that humble's queries do not have yet. Rows that tie on count
// get a title tie-break, so results can be compared with the naive store.
package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"path/filepath"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar/bench"
	"github.com/Dimirolz/humble/spikes/go-columnar/gen"
	"github.com/google/uuid"
)

const ddlEvents = `CREATE TABLE IF NOT EXISTS events (
	event_type STRING, user_id UUID, site_id STRING, session_id UUID, timestamp TIMESTAMP,
	pathname STRING, hostname STRING, country STRING, city STRING,
	referrer_hostname STRING, referrer_pathname STRING,
	os STRING, os_version STRING, browser STRING, browser_version STRING, screen_type STRING,
	properties JSON,
	utm_medium STRING, utm_source STRING, utm_campaign STRING, utm_content STRING, utm_term STRING)`

const ddlIndex = `CREATE INDEX IF NOT EXISTS idx_events_type_timestamp ON events(event_type, timestamp)`

const ddlSessions = `CREATE TABLE IF NOT EXISTS sessions (
	session_id UUID, hostname VARCHAR, duration UINTEGER, start TIMESTAMP, pageviews UINTEGER, is_bounce BOOLEAN,
	entry_page VARCHAR, exit_page VARCHAR, site_id VARCHAR, user_id UUID, country VARCHAR, city VARCHAR, screen_type VARCHAR,
	utm_medium VARCHAR, utm_source VARCHAR, utm_campaign VARCHAR, utm_content VARCHAR, utm_term VARCHAR,
	os VARCHAR, os_version VARCHAR, browser VARCHAR, browser_version VARCHAR)`

type engine struct {
	db   *sql.DB
	conn driver.Conn
}

func (e *engine) Append(evs []gen.Event, ss []gen.Session) error {
	a, err := newAppender(e.conn, "", "events")
	if err != nil {
		return err
	}
	for i := range evs {
		v := &evs[i]
		if err := a.AppendRow(v.EventType, uuidT(v.UserID), v.SiteID, uuidT(v.SessionID), v.Timestamp, v.Pathname, v.Hostname,
			v.Country, v.City, v.ReferrerHostname, v.ReferrerPathname, v.OS, v.OSVersion, v.Browser, v.BrowserVersion, v.ScreenType,
			v.Properties, v.UTMMedium, v.UTMSource, v.UTMCampaign, v.UTMContent, v.UTMTerm); err != nil {
			return err
		}
	}
	if err := a.Close(); err != nil {
		return err
	}
	a, err = newAppender(e.conn, "", "sessions")
	if err != nil {
		return err
	}
	for i := range ss {
		s := &ss[i]
		if err := a.AppendRow(uuidT(s.SessionID), s.Hostname, s.Duration, s.Start, s.Pageviews, s.IsBounce, s.EntryPage, s.ExitPage,
			s.SiteID, uuidT(s.UserID), s.Country, s.City, s.ScreenType, s.UTMMedium, s.UTMSource, s.UTMCampaign, s.UTMContent, s.UTMTerm,
			s.OS, s.OSVersion, s.Browser, s.BrowserVersion); err != nil {
			return err
		}
	}
	return a.Close()
}

func (e *engine) Finish() error {
	_, err := e.db.Exec("CHECKPOINT")
	return err
}

func (e *engine) Close() error {
	e.conn.Close()
	return e.db.Close()
}

// Micro is humble's Buffer flush: appenders plus its session UPDATE transaction.
func (e *engine) Micro(evs []gen.Event, ss []gen.Session, ups []gen.Update) error {
	if err := e.Append(evs, ss); err != nil {
		return err
	}
	ctx := context.Background()
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	st, err := tx.PrepareContext(ctx, `UPDATE sessions SET
		pageviews = pageviews + 1, exit_page = ?, duration = epoch(? - start), is_bounce = ?
		WHERE session_id = ?`)
	if err != nil {
		tx.Rollback()
		return err
	}
	defer st.Close()
	for _, u := range ups {
		if _, err := st.ExecContext(ctx, u.ExitPage, u.Timestamp, false, uuid.UUID(u.SessionID).String()); err != nil {
			tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

// Result shapes: key column first (or none), then numeric columns.
func (e *engine) run(query string, keyed bool, args ...any) (bench.Result, error) {
	rows, err := e.db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("%w\nin: %s", err, query)
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out bench.Result
	for rows.Next() {
		dest := make([]any, len(cols))
		for i := range dest {
			dest[i] = new(any)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		r := bench.Row{}
		for i, d := range dest {
			switch v := (*d.(*any)).(type) {
			case string:
				r.Key = v
			case time.Time:
				r.Key = v.UTC().Format("2006-01-02T15")
			case nil:
				r.Vals = append(r.Vals, 0)
			default:
				f, err := toFloat(v)
				if err != nil {
					return nil, fmt.Errorf("column %d: %w", i, err)
				}
				r.Vals = append(r.Vals, f)
			}
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func toFloat(v any) (float64, error) {
	switch x := v.(type) {
	case int64:
		return float64(x), nil
	case int32:
		return float64(x), nil
	case uint64:
		return float64(x), nil
	case uint32:
		return float64(x), nil
	case float64:
		return x, nil
	case float32:
		return float64(x), nil
	}
	return 0, fmt.Errorf("unexpected type %T", v)
}

const evWhere = `site_id = $1 AND event_type = 'pageview' AND timestamp >= $2 AND timestamp <= $3`
const sWhere = `site_id = $1 AND start >= $2 AND start <= $3`

func topEv(col string, n int) string {
	return fmt.Sprintf(`SELECT %[1]s AS title, COUNT(*) AS count, ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) AS percent
		FROM events WHERE %[2]s GROUP BY %[1]s ORDER BY count DESC, title LIMIT %[3]d`, col, evWhere, n)
}

func topS(col string, n int) string {
	return fmt.Sprintf(`SELECT %[1]s AS title, COUNT(*) AS count, ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) AS percent
		FROM sessions WHERE %[2]s GROUP BY %[1]s ORDER BY count DESC, title LIMIT %[3]d`, col, sWhere, n)
}

func (e *engine) Queries() []bench.Query {
	q := func(name, sql string, extra ...any) bench.Query {
		return bench.Query{Name: name, Run: func(r bench.Range) (bench.Result, error) {
			return e.run(sql, true, append([]any{r.Site, r.From, r.To}, extra...)...)
		}}
	}
	return []bench.Query{
		q("total_pageviews", `SELECT COALESCE(COUNT(*), 0) FROM events WHERE `+evWhere),
		q("unique_visitors", `SELECT COALESCE(approx_count_distinct(user_id), 0) FROM events WHERE `+evWhere),
		q("unique_visitors_exact", `SELECT COUNT(DISTINCT user_id) FROM events WHERE `+evWhere),
		q("sessions", `SELECT COUNT(*) FROM sessions WHERE `+sWhere),
		q("bounce_rate", `SELECT COALESCE(avg(cast(is_bounce as integer)), 0) FROM sessions WHERE `+sWhere),
		q("avg_duration", `SELECT COALESCE(avg(duration), 0) FROM sessions WHERE `+sWhere),
		q("views_per_visit", `SELECT COALESCE(avg(pageviews), 0) FROM sessions WHERE `+sWhere),
		q("top_pages", topEv("pathname", 10)),
		q("top_referrers", topEv("referrer_hostname", 10)),
		q("top_countries", topS("country", 10)),
		q("browsers", topS("browser", 5)),
		q("devices", topS("screen_type", 5)),
		q("pageviews_per_day", `SELECT date_trunc('day', timestamp) AS date, COUNT(*) FROM events WHERE `+evWhere+` GROUP BY 1 ORDER BY 1`),
		q("pageviews_per_hour", `SELECT date_trunc('hour', timestamp) AS date, COUNT(*) FROM events WHERE `+evWhere+` GROUP BY 1 ORDER BY 1`),
		q("visitors_per_day", `SELECT date_trunc('day', timestamp) AS date, approx_count_distinct(user_id) FROM events WHERE `+evWhere+` GROUP BY 1 ORDER BY 1`),
		q("bounce_per_day", `SELECT date_trunc('day', start) AS date, avg(cast(is_bounce as integer)) FROM sessions WHERE `+sWhere+` GROUP BY 1 ORDER BY 1`),
		q("filtered_country_path", `SELECT COUNT(*), approx_count_distinct(user_id) FROM events WHERE `+evWhere+` AND country = $4 AND pathname = $5`, gen.FilterCountry(), gen.FilterPath()),
		q("utm_campaigns_join", `SELECT
			COALESCE(e.utm_campaign, '(none)') AS title,
			COALESCE(approx_count_distinct(e.user_id), 0) AS visitors,
			COUNT(*) AS views,
			AVG(CASE WHEN s.duration IS NOT NULL THEN s.duration ELSE 0 END) AS avg_duration,
			SUM(CASE WHEN s.is_bounce THEN 1 ELSE 0 END)::float / COALESCE(approx_count_distinct(e.session_id), 0) AS engagement_rate,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) AS views_percent,
			ROUND(COALESCE(approx_count_distinct(e.user_id), 0)::float / SUM(COALESCE(approx_count_distinct(e.user_id), 0)) OVER() * 100, 2) AS visitors_percent
		FROM events e LEFT JOIN sessions s USING(session_id)
		WHERE e.site_id = $1 AND timestamp >= $2 AND timestamp <= $3 AND event_type = 'pageview'
		GROUP BY e.utm_campaign HAVING title != '(none)' ORDER BY views DESC, title LIMIT 6`),
	}
}

func main() {
	bench.Main(func(dir string, create bool, o bench.Options) (bench.Engine, error) {
		dsn := filepath.Join(dir, "duck.db")
		if o.Threads > 0 {
			dsn += fmt.Sprintf("?threads=%d", o.Threads)
		}
		connector, err := newConnector(dsn, nil)
		if err != nil {
			return nil, err
		}
		conn, err := connector.Connect(context.Background())
		if err != nil {
			return nil, err
		}
		db := sql.OpenDB(connector)
		if create {
			ddl := []string{ddlEvents, ddlSessions}
			if o.Index {
				ddl = append(ddl, ddlIndex)
			}
			for _, s := range ddl {
				if _, err := db.Exec(s); err != nil {
					return nil, err
				}
			}
		}
		return &engine{db, conn}, nil
	}, "duckdb "+driverName)
}
