package services

import (
	"testing"
	"time"

	"github.com/Dimirolz/humble/migrate"
	"github.com/jmoiron/sqlx"
	"github.com/stretchr/testify/assert"
)

// setupTestDB sets up an in-memory DuckDB database for testing
func setupTestDB(t *testing.T) (*sqlx.DB, func()) {
	db, err := sqlx.Open("duckdb", "")
	if err != nil {
		t.Fatalf("Failed to open in-memory DuckDB: %v", err)
	}

	err = migrate.MigrateDuckDB(db)
	if err != nil {
		t.Fatalf("Failed to migrate DuckDB: %v", err)
	}

	return db, func() {
		db.Close()
	}
}

// TestAnalytics groups all analytics tests
func TestAnalytics(t *testing.T) {
	tests := []struct {
		name     string
		testFunc func(*testing.T, *AnalyticsService)
	}{
		{"GetCities", testGetCities},
		{"GetCountries", testGetCountries},
		{"GetDeviceSizes", testGetDeviceSizes},
		{"GetOperatingSystems", testGetOperatingSystems},
		{"GetBrowsers", testGetBrowsers},
		{"GetExitPages", testGetExitPages},
		{"GetEntryPages", testGetEntryPages},
		{"GetTopPages", testGetTopPages},
		{"GetBounceRate", testGetBounceRate},
		{"GetAverageVisitDuration", testGetAverageVisitDuration},
		{"GetTotalVisits", testGetTotalVisits},
		{"GetViewsPerVisit", testGetViewsPerVisit},
		{"GetTotalPageviews", testGetTotalPageviews},
		{"GetUniqueVisitors", testGetUniqueVisitors},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			db, teardown := setupTestDB(t)
			defer teardown()

			analyticsService := NewAnalyticsService(db)
			tt.testFunc(t, analyticsService)
		})
	}
}

// insertTestData is a generic function to insert test data
func insertTestData(t *testing.T, db *sqlx.DB, query string, data []interface{}) {
	for _, d := range data {
		_, err := db.Exec(query, d.([]interface{})...)
		if err != nil {
			t.Fatalf("Failed to insert test data: %v", err)
		}
	}
}

func testGetCities(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "New York"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "London"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "Paris"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "Tokyo"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "London"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "New York"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "Berlin"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, city) VALUES (?, ?)", testData)

	// Test GetCities method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	cities, err := analyticsService.GetCities(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedCities := []City{
		{Title: "London", Count: 2},
		{Title: "New York", Count: 1},
		{Title: "Paris", Count: 1},
		{Title: "Tokyo", Count: 1},
	}

	assert.ElementsMatch(t, expectedCities, cities, "City counts should match")
}

func testGetCountries(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "USA"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "UK"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "France"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "Japan"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "UK"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "USA"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "Germany"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, country) VALUES (?, ?)", testData)

	// Test GetCountries method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	countries, err := analyticsService.GetCountries(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedCountries := []Country{
		{Title: "UK", Count: 2},
		{Title: "USA", Count: 1},
		{Title: "France", Count: 1},
		{Title: "Japan", Count: 1},
	}

	assert.ElementsMatch(t, expectedCountries, countries, "Country counts should match")
}

func testGetDeviceSizes(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "Desktop"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "Mobile"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "Desktop"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "Tablet"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "Mobile"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "Desktop"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "Mobile"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, screen_type) VALUES (?, ?)", testData)

	// Test GetDeviceSizes method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	deviceSizes, err := analyticsService.GetDeviceSizes(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedDeviceSizes := []DeviceSize{
		{Title: "Mobile", Count: 2},
		{Title: "Desktop", Count: 2},
		{Title: "Tablet", Count: 1},
	}

	assert.ElementsMatch(t, expectedDeviceSizes, deviceSizes, "Device size counts should match")
}

func testGetOperatingSystems(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "Windows"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "Windows"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "macOS"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "Linux"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "Windows"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "macOS"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "iOS"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, OS) VALUES (?, ?)", testData)

	// Test GetOperatingSystems method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	operatingSystems, err := analyticsService.GetOperatingSystems(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedOperatingSystems := []OperatingSystem{
		{Title: "Windows", Count: 2},
		{Title: "macOS", Count: 2},
		{Title: "Linux", Count: 1},
	}

	assert.ElementsMatch(t, expectedOperatingSystems, operatingSystems, "Operating system counts should match")
}

func testGetBrowsers(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 1, 1, 0, 0, 0, 0, time.UTC), "Chrome"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "Chrome"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "Firefox"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "Chrome"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "Safari"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "Chrome"},
		[]interface{}{time.Date(2024, 1, 5, 0, 0, 0, 0, time.UTC), "Safari"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, browser) VALUES (?, ?)", testData)

	// Test GetBrowsers method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	browsers, err := analyticsService.GetBrowsers(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedBrowsers := []Browser{
		{Title: "Chrome", Count: 3},
		{Title: "Firefox", Count: 1},
		{Title: "Safari", Count: 1},
	}

	assert.ElementsMatch(t, expectedBrowsers, browsers, "Browser counts should match")
}

func testGetExitPages(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "/about"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "/contact"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "/blog"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, exit_page) VALUES (?, ?)", testData)

	// Test GetExitPages method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	exitPages, err := analyticsService.GetExitPages(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedExitPages := []Page{
		{Title: "/products", Count: 2},
		{Title: "/about", Count: 1},
		{Title: "/contact", Count: 1},
		{Title: "/home", Count: 1},
	}

	assert.ElementsMatch(t, expectedExitPages, exitPages, "Exit page counts should match")
}

func testGetEntryPages(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "/about"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "/blog"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "/contact"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, entry_page) VALUES (?, ?)", testData)

	// Test GetEntryPages method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	entryPages, err := analyticsService.GetEntryPages(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedEntryPages := []Page{
		{Title: "/products", Count: 2},
		{Title: "/home", Count: 1},
		{Title: "/about", Count: 1},
		{Title: "/blog", Count: 1},
	}

	assert.ElementsMatch(t, expectedEntryPages, entryPages, "Entry page counts should match")
}

func testGetTopPages(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), "/home"},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), "/about"},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), "/blog"},
		[]interface{}{time.Date(2023, 1, 5, 1, 0, 0, 0, time.UTC), "/products"},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), "/contact"},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO pageviews (timestamp, pathname) VALUES (?, ?)", testData)

	// Test GetTopPages method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	topPages, err := analyticsService.GetTopPages(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedTopPages := []Page{
		{Title: "/products", Count: 3},
		{Title: "/home", Count: 1},
		{Title: "/about", Count: 1},
		{Title: "/blog", Count: 1},
	}

	assert.ElementsMatch(t, expectedTopPages, topPages, "Top page counts should match")
}

func testGetBounceRate(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 1, 0, 0, 0, 0, time.UTC), true},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), true},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC), false},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), true},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC), true},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), false},
		[]interface{}{time.Date(2023, 1, 3, 1, 0, 0, 0, time.UTC), false},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), true},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), false},
		[]interface{}{time.Date(2024, 1, 5, 0, 0, 0, 0, time.UTC), false},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, is_bounce) VALUES (?, ?)", testData)

	// Test GetBounceRate method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	bounceRates, err := analyticsService.GetBounceRate(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedBounceRates := map[time.Time]float32{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 0.5,
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 1.0,
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 0.0,
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 1.0,
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 0.0,
	}

	assert.Equal(t, len(expectedBounceRates), len(bounceRates), "Number of days should match")

	for date, expectedRate := range expectedBounceRates {
		actualRate, exists := bounceRates[date]
		assert.True(t, exists, "Bounce rate should exist for date: %v", date)
		assert.InDelta(t, expectedRate, actualRate, 0.001, "Bounce rate should match for date: %v", date)
	}
}

func testGetAverageVisitDuration(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), 120},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), 180},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC), 240},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), 300},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC), 360},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), 420},
		[]interface{}{time.Date(2023, 1, 3, 1, 0, 0, 0, time.UTC), 480},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), 540},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), 600},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), 660},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, duration) VALUES (?, ?)", testData)

	// Test GetAverageVisitDuration method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	averageVisitDurations, err := analyticsService.GetAverageVisitDuration(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedAverageVisitDurations := map[time.Time]int{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 210, // (180 + 240) / 2
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 330, // (300 + 360) / 2
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 450, // (420 + 480) / 2
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 540,
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 600,
	}

	assert.Equal(t, len(expectedAverageVisitDurations), len(averageVisitDurations), "Number of days should match")

	for date, expectedDuration := range expectedAverageVisitDurations {
		actualDuration, exists := averageVisitDurations[date]
		assert.True(t, exists, "Average visit duration should exist for date: %v", date)
		assert.Equal(t, expectedDuration, actualDuration, "Average visit duration should match for date: %v", date)
	}
}

func testGetTotalVisits(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 2, 2, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC)},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start) VALUES (?)", testData)

	// Test GetTotalVisits method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	totalVisits, err := analyticsService.GetTotalVisits(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedTotalVisits := map[time.Time]int{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 2,
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 3,
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 1,
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 1,
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 1,
	}

	assert.Equal(t, len(expectedTotalVisits), len(totalVisits), "Number of days should match")

	for date, expectedCount := range expectedTotalVisits {
		actualCount, exists := totalVisits[date]
		assert.True(t, exists, "Total visits should exist for date: %v", date)
		assert.Equal(t, expectedCount, actualCount, "Total visits should match for date: %v", date)
	}
}

func testGetViewsPerVisit(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), 3},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), 2},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC), 4},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC), 3},
		[]interface{}{time.Date(2023, 1, 2, 2, 0, 0, 0, time.UTC), 5},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), 6},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), 2},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), 4},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), 3},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO sessions (start, pageviews) VALUES (?, ?)", testData)

	// Test GetViewsPerVisit method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	viewsPerVisit, err := analyticsService.GetViewsPerVisit(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedViewsPerVisit := map[time.Time]float32{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 3.0, // (2 + 4) / 2
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 3.0, // (1 + 3 + 5) / 3
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 6.0, // 6 / 1
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 2.0, // 2 / 1
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 4.0, // 4 / 1
	}

	assert.Equal(t, len(expectedViewsPerVisit), len(viewsPerVisit), "Number of days should match")

	for date, expectedViews := range expectedViewsPerVisit {
		actualViews, exists := viewsPerVisit[date]
		assert.True(t, exists, "Views per visit should exist for date: %v", date)
		assert.InDelta(t, expectedViews, actualViews, 0.001, "Views per visit should match for date: %v", date)
	}
}

func testGetTotalPageviews(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 1, 2, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 3, 1, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 3, 2, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 3, 3, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC)},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC)},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO pageviews (timestamp) VALUES (?)", testData)

	// Test GetTotalPageviews method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	totalPageviews, err := analyticsService.GetTotalPageviews(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedTotalPageviews := map[time.Time]int{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 3,
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 2,
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 4,
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 1,
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 1,
	}

	assert.Equal(t, len(expectedTotalPageviews), len(totalPageviews), "Number of days should match")

	for date, expectedCount := range expectedTotalPageviews {
		actualCount, exists := totalPageviews[date]
		assert.True(t, exists, "Total pageviews should exist for date: %v", date)
		assert.Equal(t, expectedCount, actualCount, "Total pageviews should match for date: %v", date)
	}
}

func testGetUniqueVisitors(t *testing.T, analyticsService *AnalyticsService) {
	// Insert test data
	testData := []interface{}{
		[]interface{}{time.Date(2022, 12, 31, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 1, 1, 0, 0, 0, time.UTC), 2},
		[]interface{}{time.Date(2023, 1, 1, 2, 0, 0, 0, time.UTC), 3},
		[]interface{}{time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 2, 1, 0, 0, 0, time.UTC), 2},
		[]interface{}{time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 3, 1, 0, 0, 0, time.UTC), 2},
		[]interface{}{time.Date(2023, 1, 3, 2, 0, 0, 0, time.UTC), 3},
		[]interface{}{time.Date(2023, 1, 3, 3, 0, 0, 0, time.UTC), 4},
		[]interface{}{time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC), 5},
		[]interface{}{time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC), 1},
		[]interface{}{time.Date(2023, 1, 6, 0, 0, 0, 0, time.UTC), 2},
	}

	insertTestData(t, analyticsService.db, "INSERT INTO pageviews (timestamp, user_id) VALUES (?, ?)", testData)

	// Test GetUniqueVisitors method
	fromDate := time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC)
	toDate := time.Date(2023, 1, 5, 23, 59, 59, 0, time.UTC)

	uniqueVisitors, err := analyticsService.GetUniqueVisitors(fromDate, toDate)
	assert.NoError(t, err)

	// Assert results
	expectedUniqueVisitors := map[time.Time]int{
		time.Date(2023, 1, 1, 0, 0, 0, 0, time.UTC): 3,
		time.Date(2023, 1, 2, 0, 0, 0, 0, time.UTC): 2,
		time.Date(2023, 1, 3, 0, 0, 0, 0, time.UTC): 4,
		time.Date(2023, 1, 4, 0, 0, 0, 0, time.UTC): 1,
		time.Date(2023, 1, 5, 0, 0, 0, 0, time.UTC): 1,
	}

	assert.Equal(t, len(expectedUniqueVisitors), len(uniqueVisitors), "Number of days should match")

	for date, expectedCount := range expectedUniqueVisitors {
		actualCount, exists := uniqueVisitors[date]
		assert.True(t, exists, "Unique visitors count should exist for date: %v", date)
		assert.Equal(t, expectedCount, actualCount, "Unique visitors count should match for date: %v", date)
	}
}
