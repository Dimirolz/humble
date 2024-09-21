package services

import (
	"database/sql"
	"sort"
	"time"

	"github.com/Dimirolz/humble/utils"
)

type Page struct {
	Pathname string
	Count    int
}

type TitleCount struct {
	Title string
	Count int
}

type Browser = TitleCount
type OperatingSystem = TitleCount
type DeviceSize = TitleCount
type Country = TitleCount
type City = TitleCount

type AnalyticsService struct {
	db *sql.DB
}

func NewAnalyticsService(db *sql.DB) *AnalyticsService {
	return &AnalyticsService{db: db}
}

func (a *AnalyticsService) GetCities(fromDate, toDate time.Time) ([]City, error) {
	// @TODO: write tests for checking correctness of this
	rows, err := a.db.Query(`
		SELECT 
			city,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			city
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	cities := make([]City, 0)

	for rows.Next() {
		var city string
		var cityCount int
		if err := rows.Scan(&city, &cityCount); err != nil {
			return nil, err
		}
		cities = append(cities, City{Title: city, Count: cityCount})
	}

	sort.Slice(cities, func(i, j int) bool {
		return cities[i].Count > cities[j].Count
	})

	return cities, nil
}

func (a *AnalyticsService) GetCountries(fromDate, toDate time.Time) ([]Country, error) {
	// @TODO: write tests for checking correctness of this
	rows, err := a.db.Query(`
		SELECT 
			country,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			country
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var countries []Country

	for rows.Next() {
		var country string
		var countryCount int
		if err := rows.Scan(&country, &countryCount); err != nil {
			return nil, err
		}
		countries = append(countries, Country{Title: country, Count: countryCount})
	}

	sort.Slice(countries, func(i, j int) bool {
		return countries[i].Count > countries[j].Count
	})

	return countries, nil
}

func (a *AnalyticsService) GetDeviceSizes(fromDate, toDate time.Time) ([]DeviceSize, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := a.db.Query(`
		SELECT 
			screen_type,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			screen_type
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var deviceSizes []DeviceSize

	for rows.Next() {
		var deviceSize string
		var deviceSizeCount int
		if err := rows.Scan(&deviceSize, &deviceSizeCount); err != nil {
			return nil, err
		}
		deviceSizes = append(deviceSizes, DeviceSize{Title: deviceSize, Count: deviceSizeCount})
	}

	sort.Slice(deviceSizes, func(i, j int) bool {
		return deviceSizes[i].Count > deviceSizes[j].Count
	})

	return deviceSizes, nil
}

func (a *AnalyticsService) GetOperatingSystems(fromDate, toDate time.Time) ([]OperatingSystem, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := a.db.Query(`
		SELECT 
			OS,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			OS
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var operatingSystems []OperatingSystem

	for rows.Next() {
		var operatingSystem string
		var operatingSystemCount int
		if err := rows.Scan(&operatingSystem, &operatingSystemCount); err != nil {
			return nil, err
		}
		operatingSystems = append(operatingSystems, OperatingSystem{Title: operatingSystem, Count: operatingSystemCount})
	}

	sort.Slice(operatingSystems, func(i, j int) bool {
		return operatingSystems[i].Count > operatingSystems[j].Count
	})

	return operatingSystems, nil
}

func (a *AnalyticsService) GetBrowsers(fromDate, toDate time.Time) ([]Browser, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := a.db.Query(`
		SELECT 
			browser,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			browser
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var browsers []Browser

	for rows.Next() {
		var browser string
		var browserCount int
		if err := rows.Scan(&browser, &browserCount); err != nil {
			return nil, err
		}
		browsers = append(browsers, Browser{Title: browser, Count: browserCount})
	}

	sort.Slice(browsers, func(i, j int) bool {
		return browsers[i].Count > browsers[j].Count
	})

	return browsers, nil
}

func (a *AnalyticsService) GetExitPages(fromDate, toDate time.Time) ([]Page, error) {
	rows, err := a.db.Query(`
		SELECT 
			exit_page,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			exit_page
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var exitPages []Page

	for rows.Next() {
		var exitPage string
		var exitPageCount int
		if err := rows.Scan(&exitPage, &exitPageCount); err != nil {
			return nil, err
		}
		exitPages = append(exitPages, Page{Pathname: exitPage, Count: exitPageCount})
	}

	sort.Slice(exitPages, func(i, j int) bool {
		return exitPages[i].Count > exitPages[j].Count
	})

	return exitPages, nil
}

func (a *AnalyticsService) GetTopPages(fromDate, toDate time.Time) ([]Page, error) {
	rows, err := a.db.Query(`
		SELECT 
			pathname,
			COUNT(*)
		FROM 
			pageviews
		WHERE 
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			pathname
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var topPages []Page

	for rows.Next() {
		var topPage string
		var topPageCount int
		if err := rows.Scan(&topPage, &topPageCount); err != nil {
			return nil, err
		}
		topPages = append(topPages, Page{Pathname: topPage, Count: topPageCount})
	}

	sort.Slice(topPages, func(i, j int) bool {
		return topPages[i].Count > topPages[j].Count
	})

	return topPages, nil
}

func (a *AnalyticsService) GetEntryPages(fromDate, toDate time.Time) ([]Page, error) {
	rows, err := a.db.Query(`
		SELECT 
			entry_page,
			COUNT(*)
		FROM 
			sessions
		WHERE 
			start >= $1 AND 
			start <= $2
		GROUP BY
			entry_page
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	var entryPages []Page

	for rows.Next() {
		var entryPage string
		var entryPageCount int
		if err := rows.Scan(&entryPage, &entryPageCount); err != nil {
			return nil, err
		}
		entryPages = append(entryPages, Page{Pathname: entryPage, Count: entryPageCount})
	}

	sort.Slice(entryPages, func(i, j int) bool {
		return entryPages[i].Count > entryPages[j].Count
	})

	return entryPages, nil
}

func (a *AnalyticsService) GetBounceRate(fromDate, toDate time.Time) (map[time.Time]float32, error) {
	rows, err := a.db.Query(`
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
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	bounceRate, err := utils.ScanRows[float32](rows)
	if err != nil {
		return nil, err
	}

	return bounceRate, nil
}

func (a *AnalyticsService) GetAverageVisitDuration(fromDate, toDate time.Time) (map[time.Time]int, error) {
	rows, err := a.db.Query(`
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
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}

	defer rows.Close()

	averageVisitDuration, err := utils.ScanRows[float32](rows)

	if err != nil {
		return nil, err
	}

	averageVisitDurationInts := make(map[time.Time]int)
	for date, v := range averageVisitDuration {
		averageVisitDurationInts[date] = int(v)
	}

	return averageVisitDurationInts, nil
}

func (a *AnalyticsService) GetViewsPerVisit(fromDate, toDate time.Time) (map[time.Time]float32, error) {
	rows, err := a.db.Query(`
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
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}
	defer rows.Close()

	viewsPerVisit, err := utils.ScanRows[float32](rows)
	if err != nil {
		return nil, err
	}

	return viewsPerVisit, nil
}

func (a *AnalyticsService) GetTotalPageviews(fromDate, toDate time.Time) (map[time.Time]int, error) {
	rows, err := a.db.Query(`
		SELECT 
			COUNT(*),
			date_trunc('day', timestamp) AS date
		FROM 
			pageviews 
		WHERE 
			timestamp >= $1 AND 
			timestamp <= $2
		GROUP BY
			date_trunc('day', timestamp)
		ORDER BY
			date_trunc('day', timestamp)
	`, fromDate, toDate)

	if err != nil {
		return nil, err
	}
	defer rows.Close()

	totalPageviews := make(map[time.Time]int)
	for rows.Next() {
		var count int
		var date time.Time
		if err := rows.Scan(&count, &date); err != nil {
			return nil, err
		}
		totalPageviews[date] = count
	}

	return totalPageviews, nil
}

func (a *AnalyticsService) GetTotalVisits(fromDate, toDate time.Time) (map[time.Time]int, error) {
	rows, err := a.db.Query(`
		SELECT 
			COUNT(*),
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
	`, fromDate, toDate)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	totalVisits, err := utils.ScanRows[int](rows)
	if err != nil {
		return nil, err
	}
	return totalVisits, nil
}

func (a *AnalyticsService) GetUniqueVisitors(fromDate, toDate time.Time) (map[time.Time]int, error) {
	// @TODO: there can be holes between dates. We should handle it with 0 value. Right?
	// COUNT(DISTINCT user_id) vs approx_count_distinct => approx two times faster
	// @TODO: should check if approx_count_distinct is good enough in accuracy
	rows, err := a.db.Query(`
		SELECT 
			approx_count_distinct(user_id),
			date_trunc('day', timestamp) AS date
		FROM 
			pageviews 
		WHERE 
			timestamp >= $1 AND 
			timestamp <= $2 
		GROUP BY 
			date_trunc('day', timestamp)
		ORDER BY
			date_trunc('day', timestamp)
	`, fromDate, toDate)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	uniqueVisitorCounts, err := utils.ScanRows[int](rows)
	if err != nil {
		return nil, err
	}
	return uniqueVisitorCounts, nil
}
