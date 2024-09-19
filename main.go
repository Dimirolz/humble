package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"runtime"
	"sort"
	"time"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/models"
	"github.com/marcboeker/go-duckdb"
	_ "github.com/mattn/go-sqlite3"
	"github.com/oschwald/geoip2-golang"
	"golang.org/x/crypto/bcrypt"
)

func printMemUsage() {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	memData := map[string]any{
		"alloc":       bToMb(mem.Alloc),
		"total_alloc": bToMb(mem.TotalAlloc),
		"sys":         bToMb(mem.Sys),
		"num_gc":      mem.NumGC,
	}
	fmt.Println(memData)
}

// @TODO: remove after tests
func bToMb(b uint64) uint64 {
	return b / 1024 / 1024
}

func avg[T int | float32](slice map[time.Time]T) float32 {
	total := sum(slice)
	return float32(total) / float32(len(slice))
}

func sum[T int | float32](slice map[time.Time]T) T {
	var total T
	for _, count := range slice {
		total += count
	}
	return total
}

func scanRows[T int | float32](rows *sql.Rows) (map[time.Time]T, error) {
	results := make(map[time.Time]T)
	for rows.Next() {
		var result T
		var date time.Time
		if err := rows.Scan(&result, &date); err != nil {
			return nil, err
		}
		results[date] = result
	}
	return results, nil
}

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

func getCities(fromDate, toDate time.Time, db *sql.DB) ([]City, error) {
	// @TODO: write tests for checking correctness of this
	rows, err := db.Query(`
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

	var cities []City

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

func getCountries(fromDate, toDate time.Time, db *sql.DB) ([]Country, error) {
	// @TODO: write tests for checking correctness of this
	rows, err := db.Query(`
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

func getDeviceSizes(fromDate, toDate time.Time, db *sql.DB) ([]DeviceSize, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := db.Query(`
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

func getOperatingSystems(fromDate, toDate time.Time, db *sql.DB) ([]OperatingSystem, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := db.Query(`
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

func getBrowsers(fromDate, toDate time.Time, db *sql.DB) ([]Browser, error) {
	// @TODO: should we use sessions or pageviews for browsers?
	// let's make sessions for now. should dig deeper later.
	// seems like it should be unique visitors
	// distinct? no?
	rows, err := db.Query(`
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

// @TODO: refactor duplication
func getExitPages(fromDate, toDate time.Time, db *sql.DB) ([]Page, error) {
	rows, err := db.Query(`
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

func getTopPages(fromDate, toDate time.Time, db *sql.DB) ([]Page, error) {
	rows, err := db.Query(`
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

func getEntryPages(fromDate, toDate time.Time, db *sql.DB) ([]Page, error) {
	rows, err := db.Query(`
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

func getBounceRate(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]float32, error) {
	rows, err := db.Query(`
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

	bounceRate, err := scanRows[float32](rows)
	if err != nil {
		return nil, err
	}

	return bounceRate, nil
}

func getAverageVisitDuration(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]int, error) {
	rows, err := db.Query(`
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

	averageVisitDuration, err := scanRows[float32](rows)

	if err != nil {
		return nil, err
	}

	averageVisitDurationInts := make(map[time.Time]int)
	for date, v := range averageVisitDuration {
		averageVisitDurationInts[date] = int(v)
	}

	return averageVisitDurationInts, nil
}

func getViewsPerVisit(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]float32, error) {
	rows, err := db.Query(`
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

	viewsPerVisit, err := scanRows[float32](rows)
	if err != nil {
		return nil, err
	}

	return viewsPerVisit, nil
}

func getTotalPageviews(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]int, error) {
	rows, err := db.Query(`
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

func getTotalVisits(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]int, error) {
	rows, err := db.Query(`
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

	totalVisits, err := scanRows[int](rows)
	if err != nil {
		return nil, err
	}
	return totalVisits, nil
}

func getUniqueVisitors(fromDate, toDate time.Time, db *sql.DB) (map[time.Time]int, error) {
	// @TODO: there can be holes between dates. We should handle it with 0 value. Right?
	// COUNT(DISTINCT user_id) vs approx_count_distinct => approx two times faster
	// @TODO: should check if approx_count_distinct is good enough in accuracy
	rows, err := db.Query(`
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

	uniqueVisitorCounts, err := scanRows[int](rows)
	if err != nil {
		return nil, err
	}
	return uniqueVisitorCounts, nil
}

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

		// TODO: add cacheDB = sqlite with indexes and WAL
		session, pageview, err := models.NewPageview(request, nil, geoDB)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		buffer.AddData(pageview, session)

		// Steps:
		// 1. We ingest data from http.Request to a struct Request. Validate on the way +-
		// 2. We transform the Request to a struct Pageview. Validate on the way +-
		// 2.1. We update or create a session
		// 2.2. We put Session to the buffer
		// 3. We put Pageview to the buffer -
		w.Write([]byte("Hello, world!"))
	})

	mux.HandleFunc("GET /api/users", func(w http.ResponseWriter, r *http.Request) {
		users := []string{}
		start := time.Now()
		rows, err := sqliteDB.Query("SELECT username FROM users")
		fmt.Println(time.Since(start), "sqlite users select query")
		if err != nil {
			http.Error(w, "Error querying database", http.StatusInternalServerError)
			return
		}
		defer rows.Close()

		for rows.Next() {
			var username string
			if err := rows.Scan(&username); err != nil {
				http.Error(w, "Error reading usernames", http.StatusInternalServerError)
				return
			}
			users = append(users, username)
		}

		if err := rows.Err(); err != nil {
			http.Error(w, "Error iterating over rows", http.StatusInternalServerError)
			return
		}

		response, err := json.Marshal(users)
		if err != nil {
			http.Error(w, "Error marshaling usernames", http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Write(response)
	})

	mux.HandleFunc("POST /api/users", func(w http.ResponseWriter, r *http.Request) {
		var userData map[string]any
		if err := json.NewDecoder(r.Body).Decode(&userData); err != nil {
			http.Error(w, "error decoding request body", http.StatusNotFound)
			return
		}
		username, ok := userData["username"].(string)
		if !ok || username == "" {
			http.Error(w, "Username is required", http.StatusBadRequest)
			return
		}

		email, ok := userData["email"].(string)
		if !ok || email == "" {
			http.Error(w, "Email is required", http.StatusBadRequest)
			return
		}

		password, ok := userData["password"].(string)
		if !ok || password == "" {
			http.Error(w, "Password is required", http.StatusBadRequest)
			return
		}

		// Hash the password
		hashedPassword, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			http.Error(w, "Error hashing password", http.StatusInternalServerError)
			return
		}

		start := time.Now()
		// Insert into SQLite DB
		stmt, err := sqliteDB.PrepareContext(context.Background(), "INSERT INTO users(username, email, password) VALUES(?, ?, ?)")
		if err != nil {
			http.Error(w, "Error preparing SQL statement", http.StatusInternalServerError)
			return
		}
		defer stmt.Close()

		_, err = stmt.ExecContext(context.Background(), username, email, hashedPassword)
		if err != nil {
			http.Error(w, "Error executing SQL statement", http.StatusInternalServerError)
			return
		}

		fmt.Println(time.Since(start), "sqlite users insert query")
		printMemUsage()

		w.WriteHeader(http.StatusCreated)
		w.Write([]byte("User created successfully"))
	})

	mux.HandleFunc("GET /api/pages", func(w http.ResponseWriter, r *http.Request) {
		// @TODO: make better CORS later
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS, PUT, DELETE")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

		from := r.URL.Query().Get("from")
		to := r.URL.Query().Get("to")

		if from == "" || to == "" {
			http.Error(w, "Both 'from' and 'to' query parameters are required", http.StatusBadRequest)
			return
		}

		// Parse the 'from' and 'to' query parameters as dates
		fromDate, err := time.Parse("2006-01-02", from)
		if err != nil {
			http.Error(w, "Invalid 'from' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		toDate, err := time.Parse("2006-01-02T15:04:05", to+"T23:59:59")
		if err != nil {
			http.Error(w, "Invalid 'to' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}

		// Ensure 'from' date is before 'to' date
		if fromDate.After(toDate) {
			http.Error(w, "'from' date must be before 'to' date.", http.StatusBadRequest)
			return
		}

		startAll := time.Now()

		type pageData struct {
			entryPages []Page
			topPages   []Page
			exitPages  []Page
		}

		results := make(chan pageData)
		errors := make(chan error)

		go func() {
			start := time.Now()
			pages, err := getEntryPages(fromDate, toDate, db)
			if err != nil {
				errors <- err
				return
			}
			fmt.Println(time.Since(start), "entry pages query")
			results <- pageData{entryPages: pages}
		}()

		go func() {
			start := time.Now()
			pages, err := getTopPages(fromDate, toDate, db)
			fmt.Println(time.Since(start), "top pages query")
			if err != nil {
				errors <- err
				return
			}
			results <- pageData{topPages: pages}
		}()

		go func() {
			start := time.Now()
			pages, err := getExitPages(fromDate, toDate, db)
			fmt.Println(time.Since(start), "exit pages query")
			if err != nil {
				errors <- err
				return
			}
			results <- pageData{exitPages: pages}
		}()

		var data pageData
		for i := 0; i < 3; i++ {
			select {
			case err := <-errors:
				http.Error(w, "Failed to fetch page data", http.StatusInternalServerError)
				log.Fatal(err)
				return
			case result := <-results:
				if result.entryPages != nil {
					data.entryPages = result.entryPages
				}
				if result.topPages != nil {
					data.topPages = result.topPages
				}
				if result.exitPages != nil {
					data.exitPages = result.exitPages
				}
			}
		}

		fmt.Println(time.Since(startAll), "all pages")
		printMemUsage()

		resp := map[string][]Page{
			"entry_pages": data.entryPages,
			"top_pages":   data.topPages,
			"exit_pages":  data.exitPages,
		}

		response, err := json.Marshal(resp)
		if err != nil {
			http.Error(w, "Error marshaling entry pages", http.StatusInternalServerError)
			return
		}
		w.Write(response)
	})

	mux.HandleFunc("GET /api/locations", func(w http.ResponseWriter, r *http.Request) {
		// @TODO: make better CORS later
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS, PUT, DELETE")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

		from := r.URL.Query().Get("from")
		to := r.URL.Query().Get("to")

		if from == "" || to == "" {
			http.Error(w, "Both 'from' and 'to' query parameters are required", http.StatusBadRequest)
			return
		}

		// Parse the 'from' and 'to' query parameters as dates
		fromDate, err := time.Parse("2006-01-02", from)
		if err != nil {
			http.Error(w, "Invalid 'from' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		toDate, err := time.Parse("2006-01-02T15:04:05", to+"T23:59:59")
		if err != nil {
			http.Error(w, "Invalid 'to' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}

		// Ensure 'from' date is before 'to' date
		if fromDate.After(toDate) {
			http.Error(w, "'from' date must be before 'to' date.", http.StatusBadRequest)
			return
		}

		startAll := time.Now()

		type locationData struct {
			cities    []City
			countries []Country
		}

		results := make(chan locationData)
		errors := make(chan error)

		go func() {
			start := time.Now()
			cities, err := getCities(fromDate, toDate, db)
			if err != nil {
				errors <- err
				return
			}
			fmt.Println(time.Since(start), "browsers query")
			results <- locationData{cities: cities}
		}()

		go func() {
			start := time.Now()
			countries, err := getCountries(fromDate, toDate, db)
			fmt.Println(time.Since(start), "operating systems query")
			if err != nil {
				errors <- err
				return
			}
			results <- locationData{countries: countries}
		}()

		var data locationData
		for i := 0; i < 2; i++ {
			select {
			case err := <-errors:
				http.Error(w, "Failed to fetch page data", http.StatusInternalServerError)
				log.Fatal(err)
				return
			case result := <-results:
				if result.cities != nil {
					data.cities = result.cities
				}
				if result.countries != nil {
					data.countries = result.countries
				}
			}
		}

		fmt.Println(time.Since(startAll), "all pages")
		printMemUsage()

		// @TODO: better type for response
		resp := map[string]any{
			"cities":    data.cities,
			"countries": data.countries,
		}

		response, err := json.Marshal(resp)
		if err != nil {
			http.Error(w, "Error marshaling entry pages", http.StatusInternalServerError)
			return
		}
		w.Write(response)
	})

	mux.HandleFunc("GET /api/devices", func(w http.ResponseWriter, r *http.Request) {
		// @TODO: make better CORS later
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS, PUT, DELETE")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

		from := r.URL.Query().Get("from")
		to := r.URL.Query().Get("to")

		if from == "" || to == "" {
			http.Error(w, "Both 'from' and 'to' query parameters are required", http.StatusBadRequest)
			return
		}

		// Parse the 'from' and 'to' query parameters as dates
		fromDate, err := time.Parse("2006-01-02", from)
		if err != nil {
			http.Error(w, "Invalid 'from' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		toDate, err := time.Parse("2006-01-02T15:04:05", to+"T23:59:59")
		if err != nil {
			http.Error(w, "Invalid 'to' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}

		// Ensure 'from' date is before 'to' date
		if fromDate.After(toDate) {
			http.Error(w, "'from' date must be before 'to' date.", http.StatusBadRequest)
			return
		}

		startAll := time.Now()

		type deviceData struct {
			browsers         []Browser
			operatingSystems []OperatingSystem
			deviceSizes      []DeviceSize
		}

		results := make(chan deviceData)
		errors := make(chan error)

		go func() {
			start := time.Now()
			pages, err := getBrowsers(fromDate, toDate, db)
			if err != nil {
				errors <- err
				return
			}
			fmt.Println(time.Since(start), "browsers query")
			results <- deviceData{browsers: pages}
		}()

		go func() {
			start := time.Now()
			pages, err := getOperatingSystems(fromDate, toDate, db)
			fmt.Println(time.Since(start), "operating systems query")
			if err != nil {
				errors <- err
				return
			}
			results <- deviceData{operatingSystems: pages}
		}()

		go func() {
			start := time.Now()
			pages, err := getDeviceSizes(fromDate, toDate, db)
			fmt.Println(time.Since(start), "device sizes query")
			if err != nil {
				errors <- err
				return
			}
			results <- deviceData{deviceSizes: pages}
		}()

		var data deviceData
		for i := 0; i < 3; i++ {
			select {
			case err := <-errors:
				http.Error(w, "Failed to fetch page data", http.StatusInternalServerError)
				log.Fatal(err)
				return
			case result := <-results:
				if result.browsers != nil {
					data.browsers = result.browsers
				}
				if result.operatingSystems != nil {
					data.operatingSystems = result.operatingSystems
				}
				if result.deviceSizes != nil {
					data.deviceSizes = result.deviceSizes
				}
			}
		}

		fmt.Println(time.Since(startAll), "all pages")
		printMemUsage()

		// @TODO: better type for response
		resp := map[string]any{
			"browsers":         data.browsers,
			"operating_system": data.operatingSystems,
			"device_sizes":     data.deviceSizes,
		}

		response, err := json.Marshal(resp)
		if err != nil {
			http.Error(w, "Error marshaling entry pages", http.StatusInternalServerError)
			return
		}
		w.Write(response)
	})

	mux.HandleFunc("GET /api/top-stats", func(w http.ResponseWriter, r *http.Request) {
		// @TODO: make better CORS later
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS, PUT, DELETE")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

		from := r.URL.Query().Get("from")
		to := r.URL.Query().Get("to")

		if from == "" || to == "" {
			http.Error(w, "Both 'from' and 'to' query parameters are required", http.StatusBadRequest)
			return
		}

		// Parse the 'from' and 'to' query parameters as dates
		fromDate, err := time.Parse("2006-01-02", from)
		if err != nil {
			http.Error(w, "Invalid 'from' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		toDate, err := time.Parse("2006-01-02T15:04:05", to+"T23:59:59")
		if err != nil {
			http.Error(w, "Invalid 'to' date format. Use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}

		// Ensure 'from' date is before 'to' date
		if fromDate.After(toDate) {
			http.Error(w, "'from' date must be before 'to' date.", http.StatusBadRequest)
			return
		}

		var dateLabels []string
		for d := fromDate; !d.After(toDate); d = d.AddDate(0, 0, 1) {
			dateLabels = append(dateLabels, d.Format("2006-01-02"))
		}

		startAll := time.Now()

		type result struct {
			uniqueVisitors       map[time.Time]int
			totalVisits          map[time.Time]int
			totalPageviews       map[time.Time]int
			viewsPerVisit        map[time.Time]float32
			averageVisitDuration map[time.Time]int
			bounceRate           map[time.Time]float32
		}

		// Create channels to receive the results from goroutines
		uniqueVisitorsChan := make(chan map[time.Time]int)
		totalVisitsChan := make(chan map[time.Time]int)
		totalPageviewsChan := make(chan map[time.Time]int)
		viewsPerVisitChan := make(chan map[time.Time]float32)
		averageVisitDurationChan := make(chan map[time.Time]int)
		bounceRateChan := make(chan map[time.Time]float32)
		errorChan := make(chan error)

		// Run each query in its own goroutine
		go func() {
			start := time.Now()
			visitors, err := getUniqueVisitors(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched unique visitors")
			if err != nil {
				errorChan <- err
				return
			}
			uniqueVisitorsChan <- visitors
		}()

		go func() {
			start := time.Now()
			visits, err := getTotalVisits(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched total visits")
			if err != nil {
				errorChan <- err
				return
			}
			totalVisitsChan <- visits
		}()

		go func() {
			start := time.Now()
			pageviews, err := getTotalPageviews(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched total pageviews")
			if err != nil {
				errorChan <- err
				return
			}
			totalPageviewsChan <- pageviews
		}()

		go func() {
			start := time.Now()
			viewsPerVisit, err := getViewsPerVisit(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched views per visit")
			if err != nil {
				errorChan <- err
				return
			}
			viewsPerVisitChan <- viewsPerVisit
		}()

		go func() {
			start := time.Now()
			averageVisitDuration, err := getAverageVisitDuration(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched average visit duration")
			if err != nil {
				errorChan <- err
				return
			}
			averageVisitDurationChan <- averageVisitDuration
		}()

		go func() {
			start := time.Now()
			bounceRate, err := getBounceRate(fromDate, toDate, db)
			fmt.Println(time.Since(start), "fetched bounce rate")
			if err != nil {
				errorChan <- err
				return
			}
			bounceRateChan <- bounceRate
		}()

		// Collect results
		var res result
		for i := 0; i < 6; i++ {
			select {
			case err := <-errorChan:
				http.Error(w, "Failed to fetch data", http.StatusInternalServerError)
				log.Fatal(err)
				return
			case visitors := <-uniqueVisitorsChan:
				res.uniqueVisitors = visitors
			case visits := <-totalVisitsChan:
				res.totalVisits = visits
			case pageviews := <-totalPageviewsChan:
				res.totalPageviews = pageviews
			case viewsPerVisit := <-viewsPerVisitChan:
				res.viewsPerVisit = viewsPerVisit
			case averageVisitDuration := <-averageVisitDurationChan:
				res.averageVisitDuration = averageVisitDuration
			case bounceRate := <-bounceRateChan:
				res.bounceRate = bounceRate
			}
		}

		fmt.Println(time.Since(startAll), "all")

		// @NOTE: dev info
		printMemUsage()

		// @TODO: make better value preparation
		// @TODO: move top_stats to array. for determenistic order
		// @TODO: maybe frontend should do this?
		totalPageviewsPlot := []int{}
		totalVisitsPlot := []int{}
		uniqueVisitorsPlot := []int{}
		viewsPerVisitPlot := []float32{}
		averageVisitDurationPlot := []int{}
		bounceRatePlot := []int{}
		for i := 0; i < len(dateLabels); i++ {
			date, err := time.Parse("2006-01-02", dateLabels[i])
			if err != nil {
				log.Printf("Error parsing date: %v", err)
				continue
			}
			count, exist := res.totalPageviews[date]
			if !exist {
				totalPageviewsPlot = append(totalPageviewsPlot, 0)
			} else {
				totalPageviewsPlot = append(totalPageviewsPlot, count)
			}

			count, exist = res.totalVisits[date]
			if !exist {
				totalVisitsPlot = append(totalVisitsPlot, 0)
			} else {
				totalVisitsPlot = append(totalVisitsPlot, count)
			}

			count, exist = res.uniqueVisitors[date]
			if !exist {
				uniqueVisitorsPlot = append(uniqueVisitorsPlot, 0)
			} else {
				uniqueVisitorsPlot = append(uniqueVisitorsPlot, count)
			}

			floatCount, exist := res.viewsPerVisit[date]
			if !exist {
				viewsPerVisitPlot = append(viewsPerVisitPlot, 0)
			} else {
				viewsPerVisitPlot = append(viewsPerVisitPlot, float32(int(floatCount*100))/float32(100))
			}

			count, exist = res.averageVisitDuration[date]
			if !exist {
				averageVisitDurationPlot = append(averageVisitDurationPlot, 0)
			} else {
				averageVisitDurationPlot = append(averageVisitDurationPlot, count)
			}

			floatCount, exist = res.bounceRate[date]
			if !exist {
				bounceRatePlot = append(bounceRatePlot, 0)
			} else {
				bounceRatePlot = append(bounceRatePlot, int(floatCount*100))
			}
		}

		uniqueVisitorsSum := sum(res.uniqueVisitors)
		totalVisitsSum := sum(res.totalVisits)
		totalPageviewsSum := sum(res.totalPageviews)
		viewsPerVisitAvg := avg(res.viewsPerVisit)
		averageVisitDurationAvg := avg(res.averageVisitDuration)
		bounceRateAvg := avg(res.bounceRate)

		data, err := json.Marshal(map[string]any{
			"from":   from,
			"to":     to,
			"labels": dateLabels,
			"metrics": []map[string]any{
				{
					"change":       0,
					"name":         "Unique visitors",
					"value":        uniqueVisitorsSum,
					"graph_metric": "visitors",
					"plot":         uniqueVisitorsPlot,
				},
				{
					"change":       0,
					"name":         "Total visits",
					"value":        totalVisitsSum,
					"graph_metric": "visits",
					"plot":         totalVisitsPlot,
				},
				{
					"value":        totalPageviewsSum,
					"name":         "Total pageviews",
					"change":       0,
					"graph_metric": "pageviews",
					"plot":         totalPageviewsPlot,
				},
				{
					"value":        float32(int(viewsPerVisitAvg*100)) / float32(100),
					"change":       0,
					"name":         "Views per visit",
					"graph_metric": "views_per_visit",
					"plot":         viewsPerVisitPlot,
				},
				{
					"value":        int(averageVisitDurationAvg),
					"change":       0,
					"name":         "Visit duration",
					"graph_metric": "visit_duration",
					"plot":         averageVisitDurationPlot,
				},
				{
					"value":        int(bounceRateAvg * 100),
					"change":       0,
					"name":         "Bounce rate",
					"graph_metric": "bounce_rate",
					"plot":         bounceRatePlot,
				},
			},
		})
		if err != nil {
			http.Error(w, "Failed to marshal data", http.StatusInternalServerError)
			return
		}
		w.Write(data)
	})

	mux.HandleFunc("GET /public/styles.css", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFile(w, r, "public/styles.css")
	})

	fmt.Println("Server is running on port 8080")
	err = http.ListenAndServe(":8080", mux)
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
