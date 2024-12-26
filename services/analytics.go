package services

import (
	"sort"
	"time"

	"github.com/Dimirolz/humble/utils"
	"github.com/jmoiron/sqlx"
	_ "github.com/marcboeker/go-duckdb"
)

type AnalyticsCount struct {
	Title   string
	Count   int
	Percent float32
}

type ExtendedAnalyticsCount struct {
	Title           string  `db:"title"`
	Views           int     `db:"views"`
	Visitors        int     `db:"visitors"`
	AvgTime         float32 `db:"avg_duration"`
	ViewsPercent    float32 `db:"views_percent"`
	VisitorsPercent float32 `db:"visitors_percent"`
	EngagmentRate   float32 `db:"engagement_rate"`
}

type TimeSeriesData[T any] map[time.Time]T

type Page = AnalyticsCount
type Sources = AnalyticsCount
type Browser = AnalyticsCount
type OperatingSystem = AnalyticsCount
type DeviceSize = AnalyticsCount
type Location = AnalyticsCount

type UTMValue = ExtendedAnalyticsCount

type AnalyticsService struct {
	db *sqlx.DB
}

func NewAnalyticsService(db *sqlx.DB) *AnalyticsService {
	return &AnalyticsService{db: db}
}

func queryNumericValue[T int | float32](query string, fromDate, toDate time.Time, db *sqlx.DB) (T, error) {
	var item T
	err := db.QueryRow(query, fromDate, toDate).Scan(&item)
	if err != nil {
		return 0, err
	}
	return item, nil
}

// Generic method for fetching count-based analytics
func getCountAnalytics(query string, fromDate, toDate time.Time, db *sqlx.DB, withPercent bool) ([]AnalyticsCount, error) {
	rows, err := db.Query(query, fromDate, toDate)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var results []AnalyticsCount
	for rows.Next() {
		var item AnalyticsCount
		if withPercent {
			if err := rows.Scan(&item.Title, &item.Count, &item.Percent); err != nil {
				return nil, err
			}
		} else {
			if err := rows.Scan(&item.Title, &item.Count); err != nil {
				return nil, err
			}
		}
		results = append(results, item)
	}

	sort.Slice(results, func(i, j int) bool {
		return results[i].Count > results[j].Count
	})
	return results, nil

}

func convertToInt(value float32, err error) (int, error) {
	return int(value * 100), err
}

func convertToInts(data TimeSeriesData[float32], err error) (TimeSeriesData[int], error) {
	intResults := make(TimeSeriesData[int], len(data))
	for key, v := range data {
		intResults[key] = int(v * 100)
	}

	return intResults, err
}

func (a *AnalyticsService) GetUTMCampaigns(fromDate, toDate time.Time) ([]UTMValue, error) {
	query := `
		SELECT 
            COALESCE(e.utm_campaign, '(none)') as title,
            COALESCE(approx_count_distinct(e.user_id), 0) as visitors,
            COUNT(*) as views,
            AVG(CASE 
                WHEN s.duration IS NOT NULL THEN s.duration 
                ELSE 0 
            END) as avg_duration,
            SUM(CASE 
                WHEN s.is_bounce THEN 1 
                ELSE 0 
            END)::float / COALESCE(approx_count_distinct(e.session_id), 0) as engagement_rate,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as views_percent,
			ROUND(COALESCE(approx_count_distinct(e.user_id), 0)::float / SUM(COALESCE(approx_count_distinct(e.user_id), 0)) OVER() * 100, 2) as visitors_percent
        FROM events e
        LEFT JOIN sessions s USING(session_id)
        WHERE timestamp BETWEEN ? AND ?
            AND event_type = 'pageview'
        GROUP BY e.utm_campaign
        HAVING title != '(none)'
        ORDER BY views DESC
		LIMIT 7
	`

	var campaigns []UTMValue

	err := a.db.Select(&campaigns, query, fromDate, toDate)

	return campaigns, err
}

func (a *AnalyticsService) GetUTMTerms(fromDate, toDate time.Time) ([]UTMValue, error) {
	query := `
		SELECT 
            COALESCE(e.utm_term, '(none)') as title,
            COALESCE(approx_count_distinct(e.user_id), 0) as visitors,
            COUNT(*) as views,
            AVG(CASE 
                WHEN s.duration IS NOT NULL THEN s.duration 
                ELSE 0 
            END) as avg_duration,
            SUM(CASE 
                WHEN s.is_bounce THEN 1 
                ELSE 0 
            END)::float / COALESCE(approx_count_distinct(e.session_id), 0) as engagement_rate
        FROM events e
        LEFT JOIN sessions s USING(session_id)
        WHERE timestamp BETWEEN ? AND ?
            AND event_type = 'pageview'
        GROUP BY e.utm_term
        HAVING title != '(none)'
        ORDER BY visitors DESC
	`

	var terms []UTMValue

	err := a.db.Select(&terms, query, fromDate, toDate)

	return terms, err
}

func (a *AnalyticsService) GetUTMContent(fromDate, toDate time.Time) ([]UTMValue, error) {
	query := `
		SELECT 
            COALESCE(e.utm_content, '(none)') as title,
            COALESCE(approx_count_distinct(e.user_id), 0) as visitors,
            COUNT(*) as views,
            AVG(CASE 
                WHEN s.duration IS NOT NULL THEN s.duration 
                ELSE 0 
            END) as avg_duration,
            SUM(CASE 
                WHEN s.is_bounce THEN 1 
                ELSE 0 
            END)::float / COALESCE(approx_count_distinct(e.session_id), 0) as engagement_rate
        FROM events e
        LEFT JOIN sessions s USING(session_id)
        WHERE timestamp BETWEEN ? AND ?
            AND event_type = 'pageview'
        GROUP BY e.utm_content
        HAVING title != '(none)'
        ORDER BY visitors DESC
	`

	var content []UTMValue

	err := a.db.Select(&content, query, fromDate, toDate)

	return content, err
}

func (a *AnalyticsService) GetUTMMedium(fromDate, toDate time.Time) ([]UTMValue, error) {
	query := `
		SELECT 
            COALESCE(e.utm_medium, '(none)') as title,
            COALESCE(approx_count_distinct(e.user_id), 0) as visitors,
            COUNT(*) as views,
            AVG(CASE 
                WHEN s.duration IS NOT NULL THEN s.duration 
                ELSE 0 
            END) as avg_duration,
            SUM(CASE 
                WHEN s.is_bounce THEN 1 
                ELSE 0 
            END)::float / COALESCE(approx_count_distinct(e.session_id), 0) as engagement_rate
        FROM events e
        LEFT JOIN sessions s USING(session_id)
        WHERE timestamp BETWEEN ? AND ?
            AND event_type = 'pageview'
        GROUP BY e.utm_medium
        HAVING title != '(none)'
        ORDER BY visitors DESC
	`

	var medium []UTMValue

	err := a.db.Select(&medium, query, fromDate, toDate)

	return medium, err
}

func (a *AnalyticsService) GetUTMSources(fromDate, toDate time.Time) ([]UTMValue, error) {
	query := `
		SELECT 
            COALESCE(e.utm_source, '(none)') as title,
            COALESCE(approx_count_distinct(e.user_id), 0) as visitors,
            COUNT(*) as views,
            AVG(CASE 
                WHEN s.duration IS NOT NULL THEN s.duration 
                ELSE 0 
            END) as avg_duration,
            SUM(CASE 
                WHEN s.is_bounce THEN 1 
                ELSE 0 
            END)::float / COALESCE(approx_count_distinct(e.session_id), 0) as engagement_rate
        FROM events e
        LEFT JOIN sessions s USING(session_id)
        WHERE timestamp BETWEEN ? AND ?
            AND event_type = 'pageview'
        GROUP BY e.utm_source
        HAVING title != '(none)'
        ORDER BY visitors DESC
	`

	var sources []UTMValue

	err := a.db.Select(&sources, query, fromDate, toDate)

	return sources, err
}

func (a *AnalyticsService) GetSources(fromDate, toDate time.Time) ([]Sources, error) {
	query := `
		SELECT 
			referrer_hostname as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			events
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			referrer_hostname
		ORDER BY
			count DESC
		LIMIT 7
	`

	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetEvents(fromDate, toDate time.Time) ([]AnalyticsCount, error) {
	query := `
		SELECT 
			event_type as title,
			COUNT(*) as count
		FROM 
			events
		WHERE 
			event_type != 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			event_type
		ORDER BY
			count DESC
		LIMIT 7
	`

	return getCountAnalytics(query, fromDate, toDate, a.db, false)
}

func (a *AnalyticsService) GetCities(fromDate, toDate time.Time) ([]Location, error) {
	query := `
		SELECT 
			city as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			city
		ORDER BY
			count DESC
		LIMIT 7
	`

	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetCountries(fromDate, toDate time.Time) ([]Location, error) {
	query := `
		SELECT 
			country as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			country
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetDeviceSizes(fromDate, toDate time.Time) ([]DeviceSize, error) {
	query := `
		SELECT 
			screen_type as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			screen_type
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetOperatingSystems(fromDate, toDate time.Time) ([]OperatingSystem, error) {
	query := `
		SELECT 
			OS as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			OS
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetBrowsers(fromDate, toDate time.Time) ([]Browser, error) {
	query := `
		SELECT 
			browser as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			browser
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetExitPages(fromDate, toDate time.Time) ([]Page, error) {
	query := `
		SELECT 
			exit_page as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			exit_page
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetEntryPages(fromDate, toDate time.Time) ([]Page, error) {
	query := `
		SELECT 
			entry_page as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			entry_page
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

func (a *AnalyticsService) GetTopPages(fromDate, toDate time.Time) ([]Page, error) {
	query := `
		SELECT 
			pathname as title,
			COUNT(*) as count,
			ROUND(COUNT(*)::float / SUM(COUNT(*)) OVER() * 100, 2) as percent
		FROM 
			events
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			pathname
		ORDER BY
			count DESC
		LIMIT 7
	`
	return getCountAnalytics(query, fromDate, toDate, a.db, true)
}

// Generic method for time-based analytics
func getTimeBasedAnalytics[T float32 | int](query string, fromDate, toDate time.Time, db *sqlx.DB) (TimeSeriesData[T], error) {
	rows, err := db.Query(query, fromDate, toDate)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return utils.ScanRows[T](rows)
}

func (a *AnalyticsService) GetBounceRateCompare(fromDate, toDate time.Time) (int, error) {
	query := `
		SELECT
			COALESCE(avg(cast(is_bounce as integer)), 0) as count,
		FROM 
			sessions 
		WHERE 
			start >= $1 AND 
			start <= $2
	`
	return convertToInt(queryNumericValue[float32](query, fromDate, toDate, a.db))
}

// TODO: we need to change bounce rate -> engagement rate
func (a *AnalyticsService) GetBounceRate(fromDate, toDate time.Time) (TimeSeriesData[int], error) {
	query := `
		SELECT 
			avg(cast(is_bounce as integer)),
			date_trunc('day', start) AS date
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			date_trunc('day', start)
		ORDER BY
			date_trunc('day', start)
	`
	return convertToInts(getTimeBasedAnalytics[float32](query, fromDate, toDate, a.db))
}
func (a *AnalyticsService) GetAverageVisitDurationCompare(fromDate, toDate time.Time) (int, error) {
	query := `
		SELECT
			COALESCE(avg(duration), 0) as count,
		FROM 
			sessions 
		WHERE 
			start >= $1 AND 
			start <= $2
	`
	return convertToInt(queryNumericValue[float32](query, fromDate, toDate, a.db))
}

func (a *AnalyticsService) GetAverageVisitDuration(fromDate, toDate time.Time) (TimeSeriesData[int], error) {
	query := `
		SELECT 
			avg(duration),
			date_trunc('day', start) AS date
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			date_trunc('day', start)
		ORDER BY
			date_trunc('day', start)
	`
	return convertToInts(getTimeBasedAnalytics[float32](query, fromDate, toDate, a.db))
}

func (a *AnalyticsService) GetViewsPerVisitCompare(fromDate, toDate time.Time) (int, error) {
	query := `
		SELECT
			COALESCE(avg(pageviews), 0) as count,
		FROM 
			sessions 
		WHERE 
			start >= $1 AND 
			start <= $2
	`
	return convertToInt(queryNumericValue[float32](query, fromDate, toDate, a.db))
}

func (a *AnalyticsService) GetViewsPerVisit(fromDate, toDate time.Time) (TimeSeriesData[int], error) {
	// TODO: do we need order by day, we can order later in frontend (or not)?
	query := `
		SELECT 
			avg(pageviews),
			date_trunc('day', start) AS date
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			date_trunc('day', start)
		ORDER BY
			date_trunc('day', start)
	`
	return convertToInts(getTimeBasedAnalytics[float32](query, fromDate, toDate, a.db))
}

func (a *AnalyticsService) GetTotalPageviewsCompare(fromDate, toDate time.Time) (int, error) {
	query := `
		SELECT
			COALESCE(COUNT(*), 0) as count,
		FROM 
			events 
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
	`
	return queryNumericValue[int](query, fromDate, toDate, a.db)
}

func (a *AnalyticsService) GetTotalPageviews(fromDate, toDate time.Time) (TimeSeriesData[int], error) {
	query := `
		SELECT 
			COUNT(*),
			date_trunc('day', timestamp) AS date
		FROM 
			events 
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			date_trunc('day', timestamp)
		ORDER BY
			date_trunc('day', timestamp)
	`
	return getTimeBasedAnalytics[int](query, fromDate, toDate, a.db)
}

func (a *AnalyticsService) GetUniqueVisitorsCompare(fromDate, toDate time.Time) (int, error) {
	query := `
		SELECT
			COALESCE(approx_count_distinct(user_id), 0) as count,
		FROM 
			events 
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2
	`
	return queryNumericValue[int](query, fromDate, toDate, a.db)
}

func (a *AnalyticsService) GetUniqueVisitors(fromDate, toDate time.Time) (TimeSeriesData[int], error) {
	query := `
		SELECT 
			approx_count_distinct(user_id),
			date_trunc('day', timestamp) AS date
		FROM 
			events 
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND 
			timestamp <= $2 
		GROUP BY 
			date_trunc('day', timestamp)
		ORDER BY
			date_trunc('day', timestamp)
	`
	return getTimeBasedAnalytics[int](query, fromDate, toDate, a.db)
}

func (a *AnalyticsService) GetOnline(_, _ time.Time) (int, error) {
	now := time.Now()
	fiveMinutesAgo := now.Add(-5 * time.Minute)

	query := `
		SELECT
			COALESCE(approx_count_distinct(user_id), 0) as count
		FROM 
			events 
		WHERE 
			event_type = 'pageview' AND
			timestamp >= $1 AND
			timestamp <= $2
	`
	return queryNumericValue[int](query, fiveMinutesAgo, now, a.db)
}
