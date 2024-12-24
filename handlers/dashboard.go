package handlers

import (
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/Dimirolz/humble/services"
	"github.com/Dimirolz/humble/utils"
	"github.com/labstack/echo/v4"
)

type DashboardHandler struct {
	analyticsService *services.AnalyticsService
}

func NewDashboardHandler(analyticsService *services.AnalyticsService) *DashboardHandler {
	return &DashboardHandler{analyticsService: analyticsService}
}

func (h *DashboardHandler) HandleUTM(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type utmData struct {
		campaigns []services.UTMCampaign
		sources   []services.UTMSources
		medium    []services.UTMMedium
		content   []services.UTMContent
		terms     []services.UTMTerms
	}

	results := make(chan utmData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		campaigns, err := h.analyticsService.GetUTMCampaigns(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "utm campaigns query")
		results <- utmData{campaigns: campaigns}
	}()

	// go func() {
	// 	start := time.Now()
	// 	sources, err := h.analyticsService.GetUTMSources(fromDate, toDate)
	// 	if err != nil {
	// 		errors <- err
	// 		return
	// 	}
	// 	fmt.Println(time.Since(start), "utm sources query")
	// 	results <- utmData{sources: sources}
	// }()

	// go func() {
	// 	start := time.Now()
	// 	medium, err := h.analyticsService.GetUTMMedium(fromDate, toDate)
	// 	if err != nil {
	// 		errors <- err
	// 		return
	// 	}
	// 	fmt.Println(time.Since(start), "utm medium query")
	// 	results <- utmData{medium: medium}
	// }()

	// go func() {
	// 	start := time.Now()
	// 	content, err := h.analyticsService.GetUTMContent(fromDate, toDate)
	// 	if err != nil {
	// 		errors <- err
	// 		return
	// 	}
	// 	fmt.Println(time.Since(start), "utm content query")
	// 	results <- utmData{content: content}
	// }()

	// go func() {
	// 	start := time.Now()
	// 	terms, err := h.analyticsService.GetUTMTerms(fromDate, toDate)
	// 	if err != nil {
	// 		errors <- err
	// 		return
	// 	}
	// 	fmt.Println(time.Since(start), "utm terms query")
	// 	results <- utmData{terms: terms}
	// }()

	var data utmData
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.campaigns != nil {
				data.campaigns = result.campaigns
			} else if result.content != nil {
				data.content = result.content
			} else if result.medium != nil {
				data.medium = result.medium
			} else if result.sources != nil {
				data.sources = result.sources
			} else if result.terms != nil {
				data.terms = result.terms
			}
		}
	}

	fmt.Println(time.Since(startAll), "all utm")

	response := map[string][]services.ExtendedAnalyticsCount{
		"campaigns": data.campaigns,
		"sources":   data.sources,
		"medium":    data.medium,
		"content":   data.content,
		"terms":     data.terms,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandlePages(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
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
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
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

	response := map[string][]services.Page{
		"entry_pages": data.entryPages,
		"top_pages":   data.topPages,
		"exit_pages":  data.exitPages,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleEvents(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type eventData struct {
		events []services.AnalyticsCount
	}

	results := make(chan eventData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		events, err := h.analyticsService.GetEvents(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "events query")
		results <- eventData{events: events}
	}()

	var data eventData
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.events != nil {
				data.events = result.events
			}
		}
	}

	fmt.Println(time.Since(startAll), "events")
	utils.PrintMemUsage()

	// @TODO: better type for response
	response := map[string]any{
		"events": data.events,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleBrowsers(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type browserData struct {
		browsers []services.Browser
	}

	results := make(chan browserData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		browsers, err := h.analyticsService.GetBrowsers(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "browsers query")
		results <- browserData{browsers: browsers}
	}()

	var data browserData
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.browsers != nil {
				data.browsers = result.browsers
			}
		}
	}

	fmt.Println(time.Since(startAll), "browsers")
	utils.PrintMemUsage()

	// @TODO: better type for response
	response := map[string]any{
		"browsers": data.browsers,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleOS(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type osData struct {
		operatingSystems []services.OperatingSystem
	}

	results := make(chan osData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		operatingSystems, err := h.analyticsService.GetOperatingSystems(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "operating systems query")
		results <- osData{operatingSystems: operatingSystems}
	}()

	var data osData
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.operatingSystems != nil {
				data.operatingSystems = result.operatingSystems
			}
		}
	}

	fmt.Println(time.Since(startAll), "operating systems")
	utils.PrintMemUsage()

	// @TODO: better type for response
	response := map[string]any{
		"operating_systems": data.operatingSystems,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleSources(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type sourceData struct {
		sources []services.Sources
	}

	results := make(chan sourceData)
	errors := make(chan error)

	go func() {
		start := time.Now()
		sources, err := h.analyticsService.GetSources(fromDate, toDate)
		if err != nil {
			errors <- err
			return
		}
		fmt.Println(time.Since(start), "sources query")
		results <- sourceData{sources: sources}
	}()

	var data sourceData
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.sources != nil {
				data.sources = result.sources
			}
		}
	}

	fmt.Println(time.Since(startAll), "sources")
	utils.PrintMemUsage()

	// @TODO: better type for response
	response := map[string]any{
		"sources": data.sources,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleLocations(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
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
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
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
	response := map[string]any{
		"cities":    data.cities,
		"countries": data.countries,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleDevices(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()

	type deviceData struct {
		deviceSizes []services.DeviceSize
	}

	results := make(chan deviceData)
	errors := make(chan error)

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
	for i := 0; i < 1; i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			if result.deviceSizes != nil {
				data.deviceSizes = result.deviceSizes
			}
		}
	}

	fmt.Println(time.Since(startAll), "devices")
	utils.PrintMemUsage()

	// @TODO: better type for response
	response := map[string]any{
		"device_sizes": data.deviceSizes,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleTopStats(c echo.Context) error {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	var dateLabels []string
	for d := fromDate; !d.After(toDate); d = d.AddDate(0, 0, 1) {
		dateLabels = append(dateLabels, d.Format("2006-01-02"))
	}

	dateDiff := toDate.Sub(fromDate)
	previousFromDate := fromDate.Add(-dateDiff)
	previousToDate := fromDate

	startAll := time.Now()

	type result struct {
		uniqueVisitors              map[time.Time]int
		uniqueVisitorsCompare       int
		totalPageviews              map[time.Time]int
		totalPageviewsCompare       int
		viewsPerVisit               map[time.Time]float32
		viewsPerVisitCompare        float32
		averageVisitDuration        map[time.Time]int
		averageVisitDurationCompare int
		bounceRate                  map[time.Time]float32
		bounceRateCompare           float32
	}

	// Create channels to receive the results from goroutines
	uniqueVisitorsChan := make(chan map[time.Time]int)
	uniqueVisitorsCompareChan := make(chan int)
	totalPageviewsChan := make(chan map[time.Time]int)
	totalPageviewsCompareChan := make(chan int)
	viewsPerVisitChan := make(chan map[time.Time]float32)
	viewsPerVisitCompareChan := make(chan float32)
	averageVisitDurationChan := make(chan map[time.Time]int)
	averageVisitDurationCompareChan := make(chan int)
	bounceRateChan := make(chan map[time.Time]float32)
	bounceRateCompareChan := make(chan float32)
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
		pageviews, err := h.analyticsService.GetTotalPageviewsCompare(previousFromDate, previousToDate)
		fmt.Println(time.Since(start), "fetched totalpageviews compare")
		if err != nil {
			errorChan <- err
			return
		}
		totalPageviewsCompareChan <- pageviews
	}()

	go func() {
		start := time.Now()
		uniqueVisitorsCompare, err := h.analyticsService.GetUniqueVisitorsCompare(previousFromDate, previousToDate)
		fmt.Println(time.Since(start), "fetched unique visitors compare")
		if err != nil {
			errorChan <- err
			return
		}
		uniqueVisitorsCompareChan <- uniqueVisitorsCompare
	}()

	go func() {
		start := time.Now()
		viewsPerVisitCompare, err := h.analyticsService.GetViewsPerVisitCompare(previousFromDate, previousToDate)
		fmt.Println(time.Since(start), "fetched views per visit compare")
		if err != nil {
			errorChan <- err
			return
		}
		viewsPerVisitCompareChan <- viewsPerVisitCompare
	}()

	go func() {
		start := time.Now()
		averageVisitDurationCompare, err := h.analyticsService.GetAverageVisitDurationCompare(previousFromDate, previousToDate)
		fmt.Println(time.Since(start), "fetched average visit duration compare")
		if err != nil {
			errorChan <- err
			return
		}
		averageVisitDurationCompareChan <- averageVisitDurationCompare
	}()

	go func() {
		start := time.Now()
		bounceRateCompare, err := h.analyticsService.GetBounceRateCompare(previousFromDate, previousToDate)
		fmt.Println(time.Since(start), "fetched bounce rate compare")
		if err != nil {
			errorChan <- err
			return
		}
		bounceRateCompareChan <- bounceRateCompare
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
	for i := 0; i < 10; i++ {
		select {
		case err := <-errorChan:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case visitors := <-uniqueVisitorsChan:
			res.uniqueVisitors = visitors
		case pageviews := <-totalPageviewsChan:
			res.totalPageviews = pageviews
		case pageviewsCompare := <-totalPageviewsCompareChan:
			res.totalPageviewsCompare = pageviewsCompare
		case viewsPerVisit := <-viewsPerVisitChan:
			res.viewsPerVisit = viewsPerVisit
		case viewsPerVisitCompare := <-viewsPerVisitCompareChan:
			res.viewsPerVisitCompare = viewsPerVisitCompare
		case uniqueVisitorsCompare := <-uniqueVisitorsCompareChan:
			res.uniqueVisitorsCompare = uniqueVisitorsCompare
		case averageVisitDuration := <-averageVisitDurationChan:
			res.averageVisitDuration = averageVisitDuration
		case averageVisitDurationCompare := <-averageVisitDurationCompareChan:
			res.averageVisitDurationCompare = averageVisitDurationCompare
		case bounceRate := <-bounceRateChan:
			res.bounceRate = bounceRate
		case bounceRateCompare := <-bounceRateCompareChan:
			res.bounceRateCompare = bounceRateCompare
		}
	}

	fmt.Println(time.Since(startAll), "all")

	// @NOTE: dev info
	utils.PrintMemUsage()

	// @TODO: make better value preparation
	// @TODO: move top_stats to array. for determenistic order
	// @TODO: maybe frontend should do this?
	totalPageviewsPlot := []int{}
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
	totalPageviewsSum := utils.Sum(res.totalPageviews)
	viewsPerVisitAvg := utils.Avg(res.viewsPerVisit)
	averageVisitDurationAvg := utils.Avg(res.averageVisitDuration)
	bounceRateAvg := utils.Avg(res.bounceRate)

	data := map[string]any{
		"from":   fromDate.Format("2006-01-02"),
		"to":     toDate.Format("2006-01-02"),
		"labels": dateLabels,
		"metrics": []map[string]any{
			{
				"value":        totalPageviewsSum,
				"name":         "Total Views",
				"change":       totalPageviewsSum - res.totalPageviewsCompare,
				"graph_metric": "pageviews",
				"plot":         totalPageviewsPlot,
			},
			{
				"change":       uniqueVisitorsSum - res.uniqueVisitorsCompare,
				"name":         "Total Visitors",
				"value":        uniqueVisitorsSum,
				"graph_metric": "visitors",
				"plot":         uniqueVisitorsPlot,
			},
			{
				"value":        float32(int(viewsPerVisitAvg*100)) / float32(100),
				"change":       float32(int(viewsPerVisitAvg*100))/float32(100) - float32(int(res.viewsPerVisitCompare*100))/float32(100),
				"name":         "Views per Visits",
				"graph_metric": "views_per_visit",
				"plot":         viewsPerVisitPlot,
			},
			{
				"value":        int(averageVisitDurationAvg),
				"change":       int(averageVisitDurationAvg) - res.averageVisitDurationCompare,
				"name":         "Visit Duration",
				"graph_metric": "visit_duration",
				"plot":         averageVisitDurationPlot,
			},
			{
				"value":        float32(bounceRateAvg * 100),
				"change":       float32(bounceRateAvg*100) - float32(res.bounceRateCompare*100),
				"name":         "Engagement rate",
				"graph_metric": "engagement_rate",
				"plot":         bounceRatePlot,
			},
		},
	}
	return c.JSON(http.StatusOK, data)
}

func parseDateRange(r *http.Request) (time.Time, time.Time, error) {
	from := r.URL.Query().Get("from")
	to := r.URL.Query().Get("to")

	if from == "" || to == "" {
		return time.Time{}, time.Time{}, fmt.Errorf("both 'from' and 'to' query parameters are required")
	}

	fromDate, err := time.Parse("2006-01-02", from)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("invalid 'from' date format. Use YYYY-MM-DD")
	}

	toDate, err := time.Parse("2006-01-02T15:04:05", to+"T23:59:59")
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("invalid 'to' date format. Use YYYY-MM-DD")
	}

	if fromDate.After(toDate) {
		return time.Time{}, time.Time{}, fmt.Errorf("'from' date must be before 'to' date")
	}

	return fromDate, toDate, nil
}
