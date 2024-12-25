package handlers

import (
	"fmt"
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

// TODO: not sure just yet about this struct
type ComparisonResult[T any] struct {
	Current  services.TimeSeriesData[T]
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

func processTimeSeries[T int | float32](data services.TimeSeriesData[T], labels []string) []T {
	result := make([]T, len(labels))
	for i, label := range labels {
		date, _ := time.Parse("2006-01-02", label)
		if count, exists := data[date]; exists {
			result[i] = count
		}
	}

	return result
}

type MetricQuery struct {
	current  QueryFunc[services.TimeSeriesData[int]]
	previous QueryFunc[int]
	process  func(services.TimeSeriesData[int], int, []string) TopStatsMetric
}

func convertToFloats(ints []int) []float64 {
	floats := make([]float64, len(ints))
	for i, v := range ints {
		floats[i] = float64(v) / 100.0
	}
	return floats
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

	metrics := map[string]MetricQuery{
		"visitors": {
			current:  h.analyticsService.GetUniqueVisitors,
			previous: h.analyticsService.GetUniqueVisitorsCompare,
			process: func(current services.TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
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
		"pageviews": {
			current:  h.analyticsService.GetTotalPageviews,
			previous: h.analyticsService.GetTotalPageviewsCompare,
			process: func(current services.TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
				plot := processTimeSeries(current, labels)
				sum := utils.Sum(current)
				return TopStatsMetric{
					Value:       sum,
					Name:        "Total Views",
					Change:      sum - previous,
					GraphMetric: "pageviews",
					Plot:        plot,
				}
			},
		},
		"visit_duration": {
			current:  h.analyticsService.GetAverageVisitDuration,
			previous: h.analyticsService.GetAverageVisitDurationCompare,
			process: func(current services.TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
				plot := processTimeSeries(current, labels)
				currentAvg := utils.Avg(current) / 100.0
				previousAvg := float32(previous) / 100.0
				return TopStatsMetric{
					Value:       int(currentAvg),
					Name:        "Visit Duration",
					Change:      int(currentAvg - previousAvg),
					GraphMetric: "visit_duration",
					Plot:        plot,
				}
			},
		},
		"views_per_visit": {
			current:  h.analyticsService.GetViewsPerVisit,
			previous: h.analyticsService.GetViewsPerVisitCompare,
			process: func(current services.TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
				plot := processTimeSeries(current, labels)
				currentAvg := utils.Avg(current) / 100.0
				previousAvg := float32(previous) / 100.0
				return TopStatsMetric{
					Value:       currentAvg,
					Name:        "Views per Visits",
					Change:      currentAvg - previousAvg,
					GraphMetric: "views_per_visit",
					Plot:        convertToFloats(plot),
				}
			},
		},
		"engagement_rate": {
			current:  h.analyticsService.GetBounceRate,
			previous: h.analyticsService.GetBounceRateCompare,
			process: func(current services.TimeSeriesData[int], previous int, labels []string) TopStatsMetric {
				plot := processTimeSeries(current, labels)
				currentAvg := utils.Avg(current) / 100.0
				previousAvg := float32(previous) / 100.0
				return TopStatsMetric{
					Value:       currentAvg * 100,
					Name:        "Engagement rate",
					Change:      (currentAvg - previousAvg) * 100,
					GraphMetric: "engagement_rate",
					Plot:        convertToFloats(plot),
				}
			},
		},
	}

	results := make([]TopStatsMetric, 0, len(metrics))
	errors := make(chan error, 1)
	resultsChan := make(chan TopStatsMetric, len(metrics))

	for name, metric := range metrics {
		go func(name string, m MetricQuery) {
			current, err := m.current(fromDate, toDate)
			if err != nil {
				errors <- err
				return
			}

			previous, err := m.previous(previousFromDate, previousToDate)
			if err != nil {
				errors <- err
				return
			}

			resultsChan <- m.process(current, previous, dateLabels)
		}(name, metric)
	}

	for i := 0; i < len(metrics); i++ {
		select {
		case err := <-errors:
			return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
		case metric := <-resultsChan:
			results = append(results, metric)
		}
	}

	fmt.Printf("%v all top stats\n", time.Since(startAll))
	utils.PrintMemUsage()

	return c.JSON(http.StatusOK, map[string]interface{}{
		"labels":  dateLabels,
		"metrics": results,
		"from":    fromDate.Format("2006-01-02"),
		"to":      toDate.Format("2006-01-02"),
	})
}

func parseDateRange(r *http.Request) (time.Time, time.Time, error) {
	const (
		dateFormat     = "2006-01-02"
		dateTimeFormat = dateFormat + "T15:04:05"
	)

	from := r.URL.Query().Get("from")
	to := r.URL.Query().Get("to")

	if from == "" || to == "" {
		return time.Time{}, time.Time{}, fmt.Errorf("both 'from' and 'to' query parameters are required")
	}

	fromDate, err := time.Parse(dateFormat, from)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("invalid 'from' date format: must be YYYY-MM-DD")
	}

	// Parse 'to' date as just a date first, then set it to end of day
	toDate, err := time.Parse(dateFormat, to)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("invalid 'to' date format: must be YYYY-MM-DD")
	}
	toDate = toDate.Add(24*time.Hour - time.Second)

	if fromDate.After(toDate) {
		return time.Time{}, time.Time{}, fmt.Errorf("'from' date must be before 'to' date")
	}

	return fromDate, toDate, nil
}
