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

type QueryResult[T any] struct {
	Name  string
	Value T
}

// TODO: can we make it generic, btw?
type QueryFunc[T any] func(from, to time.Time) (T, error)

func handleQueries[T any](c echo.Context, queries map[string]QueryFunc[T]) (map[string]T, error) {
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return nil, echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	startAll := time.Now()
	results := make(chan QueryResult[T], len(queries))
	errors := make(chan error, len(queries))

	for name, queryFn := range queries {
		go func(name string, fn QueryFunc[T]) {
			start := time.Now()
			result, err := fn(fromDate, toDate)
			if err != nil {
				errors <- err
				return
			}

			fmt.Printf("%v %s query\n", time.Since(start), name)
			results <- QueryResult[T]{Name: name, Value: result}
		}(name, queryFn)
	}

	response := make(map[string]T)
	for i := 0; i < len(queries); i++ {
		select {
		case err := <-errors:
			// TODO: not sure that we are droping all queries if only one is broken..
			return nil, echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case result := <-results:
			response[result.Name] = result.Value
		}
	}

	fmt.Printf("%v all queries\n", time.Since(startAll))
	utils.PrintMemUsage()

	return response, nil
}

func responseWithQueries[T any](c echo.Context, queries map[string]QueryFunc[T]) error {
	response, err := handleQueries(c, queries)

	if err != nil {
		return err
	}

	return c.JSON(http.StatusOK, response)
}

func (h *DashboardHandler) HandleUTM(c echo.Context) error {
	utmQueries := map[string]QueryFunc[[]services.UTMValue]{
		"campaigns": h.analyticsService.GetUTMCampaigns,
		"sources":   h.analyticsService.GetUTMSources,
		// "medium":    h.analyticsService.GetUTM
		// "content":   data.content,
		// "terms":     data.terms,
	}

	return responseWithQueries(c, utmQueries)
}

func (h *DashboardHandler) HandlePages(c echo.Context) error {
	pageQueries := map[string]QueryFunc[[]services.Page]{
		"entry_page": h.analyticsService.GetEntryPages,
		"top_pages":  h.analyticsService.GetTopPages,
		"exit_page":  h.analyticsService.GetExitPages,
	}

	return responseWithQueries(c, pageQueries)
}

func (h *DashboardHandler) HandleEvents(c echo.Context) error {
	eventsQueries := map[string]QueryFunc[[]services.AnalyticsCount]{
		"events": h.analyticsService.GetEvents,
	}

	return responseWithQueries(c, eventsQueries)
}

func (h *DashboardHandler) HandleBrowsers(c echo.Context) error {
	browserQueries := map[string]QueryFunc[[]services.Browser]{
		"browsers": h.analyticsService.GetBrowsers,
	}

	return responseWithQueries(c, browserQueries)
}

func (h *DashboardHandler) HandleOS(c echo.Context) error {
	osQueries := map[string]QueryFunc[[]services.OperatingSystem]{
		"operating_systems": h.analyticsService.GetOperatingSystems,
	}

	return responseWithQueries(c, osQueries)
}

func (h *DashboardHandler) HandleSources(c echo.Context) error {
	sourceQueries := map[string]QueryFunc[[]services.Sources]{
		"sources": h.analyticsService.GetSources,
	}

	return responseWithQueries(c, sourceQueries)
}

func (h *DashboardHandler) HandleLocations(c echo.Context) error {
	locationQueries := map[string]QueryFunc[[]services.Location]{
		"cities":    h.analyticsService.GetCities,
		"countries": h.analyticsService.GetCountries,
	}

	return responseWithQueries(c, locationQueries)
}

func (h *DashboardHandler) HandleDevices(c echo.Context) error {
	deviceQueries := map[string]QueryFunc[[]services.DeviceSize]{
		"device_sizes": h.analyticsService.GetDeviceSizes,
	}

	return responseWithQueries(c, deviceQueries)
}

func generateDateLabels(fromDate, toDate time.Time) []string {
	var dateLabels []string
	for d := fromDate; !d.After(toDate); d = d.AddDate(0, 0, 1) {
		dateLabels = append(dateLabels, d.Format("2006-01-02"))
	}

	return dateLabels
}

type TimeSeriesData[T any] map[time.Time]T

// TODO: not sure just yet about this struct
type ComparisonResult[T any] struct {
	Current  TimeSeriesData[T]
	Previous T
	Plot     []T
}

// TODO: think about generic there
type TopStatsMetric struct {
	Value       any    `json:"value"`
	Name        string `json:"name"`
	Change      any    `json:"change"`
	GraphMetric string `json:"graph_metric"`
	Plot        any    `json:"plot"`
}

func processTimeSeries(data TimeSeriesData[int], labels []string) []int {
	result := make([]int, len(labels))
	for i, label := range labels {
		date, _ := time.Parse("2006-01-02", label)
		if count, exists := data[date]; exists {
			result[i] = count
		}
	}

	return result
}

func (h *DashboardHandler) HandleTopStats(c echo.Context) error {
	startAll := time.Now()

	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	dateDiff := toDate.Sub(fromDate)
	previousFromDate := fromDate.Add(-dateDiff)
	previousToDate := fromDate

	dateLabels := generateDateLabels(fromDate, toDate)

	queries := map[string]struct {
		current  QueryFunc[TimeSeriesData[int]]
		previous QueryFunc[int]
		process  func(TimeSeriesData[int], int, []string) TopStatsMetric
	}{
		"visitors": {
			current:  h.analyticsService.GetUniqueVisitors,
			previous: h.analyticsService.GetUniqueVisitorsCompare,
			process: func(current TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
				plot := processTimeSeries(current, labels)
				sum := utils.Sum(current)
				return TopStatsMetric{
					Value:       sum,
					Name:        "Total Visitors",
					Change:      sum - previous,
					GraphMetric: "visitors",
					Plot:        plot,
				}
			},
		},
	}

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
