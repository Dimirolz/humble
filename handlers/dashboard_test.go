package handlers

// TODO: fix tests for Echo handlers
// import (
// 	"database/sql"
// 	"encoding/json"
// 	"net/http"
// 	"net/http/httptest"
// 	"testing"
// 	"time"

// 	"github.com/Dimirolz/humble/migrate"
// 	"github.com/Dimirolz/humble/services"
// 	"github.com/stretchr/testify/assert"
// )

// // setupTestDB sets up an in-memory DuckDB database for testing
// func setupTestDB(t *testing.T) (*sql.DB, func()) {
// 	db, err := sql.Open("duckdb", "")
// 	if err != nil {
// 		t.Fatalf("Failed to open in-memory DuckDB: %v", err)
// 	}

// 	err = migrate.MigrateDuckDB(db)
// 	if err != nil {
// 		t.Fatalf("Failed to migrate DuckDB: %v", err)
// 	}

// 	return db, func() {
// 		db.Close()
// 	}
// }

// // insertTestData is a generic function to insert test data
// func insertTestData(t *testing.T, db *sql.DB, query string, data []interface{}) {
// 	for _, d := range data {
// 		_, err := db.Exec(query, d.([]interface{})...)
// 		if err != nil {
// 			t.Fatalf("Failed to insert test data: %v", err)
// 		}
// 	}
// }

// // TestDashboard groups all dashboard handler tests
// func TestDashboard(t *testing.T) {
// 	tests := []struct {
// 		name     string
// 		testFunc func(*testing.T, *DashboardHandler, *sql.DB)
// 	}{
// 		{"HandlePages", testHandlePages},
// 		{"HandleLocations", testHandleLocations},
// 		{"HandleDevices", testHandleDevices},
// 		{"HandleTopStats", testHandleTopStats},
// 	}

// 	for _, tt := range tests {
// 		t.Run(tt.name, func(t *testing.T) {
// 			db, teardown := setupTestDB(t)
// 			defer teardown()

// 			analyticsService := services.NewAnalyticsService(db)
// 			handler := NewDashboardHandler(analyticsService)
// 			tt.testFunc(t, handler, db)
// 		})
// 	}
// }

// func testHandlePages(t *testing.T, handler *DashboardHandler, db *sql.DB) {
// 	// Insert test data for pages
// 	testData := []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), "/home", "/about"},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), "/products", "/cart"},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), "/about", "/contact"},
// 	}
// 	insertTestData(t, db, "INSERT INTO sessions (start, entry_page, exit_page) VALUES (?, ?, ?)", testData)

// 	insertTestData(t, db, "INSERT INTO pageviews (timestamp, pathname) VALUES (?, ?)", []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), "/home"},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), "/products"},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), "/about"},
// 	})

// 	req, err := http.NewRequest("GET", "/api/pages?from=2023-05-01&to=2023-05-02", nil)
// 	assert.NoError(t, err)

// 	rr := httptest.NewRecorder()
// 	handler.HandlePages(rr, req)

// 	assert.Equal(t, http.StatusOK, rr.Code, "Handler returned wrong status code")

// 	var response map[string][]services.Page
// 	err = json.Unmarshal(rr.Body.Bytes(), &response)
// 	assert.NoError(t, err, "Failed to unmarshal response")

// 	assert.Len(t, response["entry_pages"], 3, "Expected 3 entry pages")
// 	assert.Len(t, response["top_pages"], 3, "Expected 3 top pages")
// 	assert.Len(t, response["exit_pages"], 3, "Expected 3 exit pages")
// }

// func testHandleLocations(t *testing.T, handler *DashboardHandler, db *sql.DB) {
// 	// Insert test data for locations
// 	testData := []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), "New York", "USA"},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), "London", "UK"},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), "Paris", "France"},
// 	}
// 	insertTestData(t, db, "INSERT INTO sessions (start, city, country) VALUES (?, ?, ?)", testData)

// 	req, err := http.NewRequest("GET", "/api/locations?from=2023-05-01&to=2023-05-02", nil)
// 	assert.NoError(t, err)

// 	rr := httptest.NewRecorder()
// 	handler.HandleLocations(rr, req)

// 	assert.Equal(t, http.StatusOK, rr.Code, "Handler returned wrong status code")

// 	var response map[string]interface{}
// 	err = json.Unmarshal(rr.Body.Bytes(), &response)
// 	assert.NoError(t, err, "Failed to unmarshal response")

// 	cities, ok := response["cities"].([]interface{})
// 	assert.True(t, ok, "Expected cities to be an array")
// 	assert.Len(t, cities, 3, "Expected 3 cities")

// 	countries, ok := response["countries"].([]interface{})
// 	assert.True(t, ok, "Expected countries to be an array")
// 	assert.Len(t, countries, 3, "Expected 3 countries")
// }

// func testHandleDevices(t *testing.T, handler *DashboardHandler, db *sql.DB) {
// 	// Insert test data for devices
// 	testData := []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), "Chrome", "Windows", "Desktop"},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), "Firefox", "macOS", "Desktop"},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), "Safari", "iOS", "Mobile"},
// 	}
// 	insertTestData(t, db, "INSERT INTO sessions (start, browser, os, screen_type) VALUES (?, ?, ?, ?)", testData)

// 	req, err := http.NewRequest("GET", "/api/devices?from=2023-05-01&to=2023-05-02", nil)
// 	assert.NoError(t, err)

// 	rr := httptest.NewRecorder()
// 	handler.HandleDevices(rr, req)

// 	assert.Equal(t, http.StatusOK, rr.Code, "Handler returned wrong status code")

// 	var response map[string]interface{}
// 	err = json.Unmarshal(rr.Body.Bytes(), &response)
// 	assert.NoError(t, err, "Failed to unmarshal response")

// 	browsers, ok := response["browsers"].([]interface{})
// 	assert.True(t, ok, "Expected browsers to be an array")
// 	assert.Len(t, browsers, 3, "Expected 3 browsers")

// 	operatingSystems, ok := response["operating_system"].([]interface{})
// 	assert.True(t, ok, "Expected operating systems to be an array")
// 	assert.Len(t, operatingSystems, 3, "Expected 3 operating systems")

// 	deviceSizes, ok := response["device_sizes"].([]interface{})
// 	assert.True(t, ok, "Expected device sizes to be an array")
// 	assert.Len(t, deviceSizes, 2, "Expected 2 device sizes")
// }

// func testHandleTopStats(t *testing.T, handler *DashboardHandler, db *sql.DB) {
// 	// Insert test data for top stats
// 	sessionData := []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), 1, 300, true},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), 2, 600, false},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), 3, 900, false},
// 	}
// 	insertTestData(t, db, "INSERT INTO sessions (start, pageviews, duration, is_bounce) VALUES (?, ?, ?, ?)", sessionData)

// 	pageviewData := []interface{}{
// 		[]interface{}{time.Date(2023, 5, 1, 0, 0, 0, 0, time.UTC), 1},
// 		[]interface{}{time.Date(2023, 5, 1, 1, 0, 0, 0, time.UTC), 2},
// 		[]interface{}{time.Date(2023, 5, 2, 0, 0, 0, 0, time.UTC), 3},
// 	}
// 	insertTestData(t, db, "INSERT INTO pageviews (timestamp, user_id) VALUES (?, ?)", pageviewData)

// 	req, err := http.NewRequest("GET", "/api/top-stats?from=2023-05-01&to=2023-05-02", nil)
// 	assert.NoError(t, err)

// 	rr := httptest.NewRecorder()
// 	handler.HandleTopStats(rr, req)

// 	assert.Equal(t, http.StatusOK, rr.Code, "Handler returned wrong status code")

// 	var response map[string]interface{}
// 	err = json.Unmarshal(rr.Body.Bytes(), &response)
// 	assert.NoError(t, err, "Failed to unmarshal response")

// 	assert.Equal(t, "2023-05-01", response["from"])
// 	assert.Equal(t, "2023-05-02", response["to"])

// 	metrics, ok := response["metrics"].([]interface{})
// 	assert.True(t, ok, "Expected metrics to be an array")
// 	assert.Len(t, metrics, 6, "Expected 6 metrics")

// 	// You can add more specific assertions for each metric if needed
// }
