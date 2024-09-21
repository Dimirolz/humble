package handlers

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/Dimirolz/humble/services"
	"github.com/Dimirolz/humble/utils"
)

type DashboardHandler struct {
	db               *sql.DB
	analyticsService *services.AnalyticsService
}

func NewDashboardHandler(db *sql.DB, analyticsService *services.AnalyticsService) *DashboardHandler {
	return &DashboardHandler{db: db, analyticsService: analyticsService}
}

func (h *DashboardHandler) HandlePages(w http.ResponseWriter, r *http.Request) {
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
		entryPages []services.Page
		topPages   []services.Page
		exitPages  []services.Page
	}

	results := make(chan pageData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		pages, err := h.analyticsService.GetEntryPages(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "entry pages query")
		results <- pageData{entryPages: pages}
	}()

	go func() {
		start := time.Now()
		pages, err := h.analyticsService.GetTopPages(fromDate, toDate)
		fmt.Println(time.Since(start), "top pages query")
		if err != nil {
			errors <- err
			return
		}
		results <- pageData{topPages: pages}
	}()

	go func() {
		start := time.Now()
		pages, err := h.analyticsService.GetExitPages(fromDate, toDate)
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
	utils.PrintMemUsage()

	resp := map[string][]services.Page{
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
}

func (h *DashboardHandler) HandleLocations(w http.ResponseWriter, r *http.Request) {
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
		cities    []services.City
		countries []services.Country
	}

	results := make(chan locationData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		cities, err := h.analyticsService.GetCities(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "cities query")
		results <- locationData{cities: cities}
	}()

	go func() {
		start := time.Now()
		countries, err := h.analyticsService.GetCountries(fromDate, toDate)
		fmt.Println(time.Since(start), "countries query")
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
	utils.PrintMemUsage()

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
}

func (h *DashboardHandler) HandleDevices(w http.ResponseWriter, r *http.Request) {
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
		browsers         []services.Browser
		operatingSystems []services.OperatingSystem
		deviceSizes      []services.DeviceSize
	}

	results := make(chan deviceData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		browsers, err := h.analyticsService.GetBrowsers(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "browsers query")
		results <- deviceData{browsers: browsers}
	}()

	go func() {
		start := time.Now()
		operatingSystems, err := h.analyticsService.GetOperatingSystems(fromDate, toDate)
		fmt.Println(time.Since(start), "operating systems query")
		if err != nil {
			errors <- err
			return
		}
		results <- deviceData{operatingSystems: operatingSystems}
	}()

	go func() {
		start := time.Now()
		deviceSizes, err := h.analyticsService.GetDeviceSizes(fromDate, toDate)
		fmt.Println(time.Since(start), "device sizes query")
		if err != nil {
			errors <- err
			return
		}
		results <- deviceData{deviceSizes: deviceSizes}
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
	utils.PrintMemUsage()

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
}

func (h *DashboardHandler) HandleTopStats(w http.ResponseWriter, r *http.Request) {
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
		visitors, err := h.analyticsService.GetUniqueVisitors(fromDate, toDate)
		fmt.Println(time.Since(start), "fetched unique visitors")
		if err != nil {
			errorChan <- err
			return
		}
		uniqueVisitorsChan <- visitors
	}()

	go func() {
		start := time.Now()
		visits, err := h.analyticsService.GetTotalVisits(fromDate, toDate)
		fmt.Println(time.Since(start), "fetched total visits")
		if err != nil {
			errorChan <- err
			return
		}
		totalVisitsChan <- visits
	}()

	go func() {
		start := time.Now()
		pageviews, err := h.analyticsService.GetTotalPageviews(fromDate, toDate)
		fmt.Println(time.Since(start), "fetched total pageviews")
		if err != nil {
			errorChan <- err
			return
		}
		totalPageviewsChan <- pageviews
	}()

	go func() {
		start := time.Now()
		viewsPerVisit, err := h.analyticsService.GetViewsPerVisit(fromDate, toDate)
		fmt.Println(time.Since(start), "fetched views per visit")
		if err != nil {
			errorChan <- err
			return
		}
		viewsPerVisitChan <- viewsPerVisit
	}()

	go func() {
		start := time.Now()
		averageVisitDuration, err := h.analyticsService.GetAverageVisitDuration(fromDate, toDate)
		fmt.Println(time.Since(start), "fetched average visit duration")
		if err != nil {
			errorChan <- err
			return
		}
		averageVisitDurationChan <- averageVisitDuration
	}()

	go func() {
		start := time.Now()
		bounceRate, err := h.analyticsService.GetBounceRate(fromDate, toDate)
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
	utils.PrintMemUsage()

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

	uniqueVisitorsSum := utils.Sum(res.uniqueVisitors)
	totalVisitsSum := utils.Sum(res.totalVisits)
	totalPageviewsSum := utils.Sum(res.totalPageviews)
	viewsPerVisitAvg := utils.Avg(res.viewsPerVisit)
	averageVisitDurationAvg := utils.Avg(res.averageVisitDuration)
	bounceRateAvg := utils.Avg(res.bounceRate)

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
}
