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

type QueryFunc[T any] func(from, to time.Time) (T, error)

func handleQuery[T any](c echo.Context, query QueryFunc[T], queryName string) error {
	start := time.Now()
	fromDate, toDate, err := parseDateRange(c.Request())
	if err != nil {
		c.Logger().Error(err)
		return echo.NewHTTPError(http.StatusBadRequest, err.Error())
	}

	result, err := query(fromDate, toDate)
	if err != nil {
		c.Logger().Error(err)
		return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
	}

	fmt.Printf("%v %s\n", time.Since(start), queryName)

	return c.JSON(http.StatusOK, result)
}

func (h *DashboardHandler) HandleUTMCampaigns(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetUTMCampaigns, "UTMCampaigns")
}

func (h *DashboardHandler) HandleUTMSources(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetUTMSources, "UTMSources")
}

func (h *DashboardHandler) HandleUTMContent(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetUTMContent, "UTMContent")
}

func (h *DashboardHandler) HandleUTMTerms(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetUTMTerms, "UTMTerms")
}

func (h *DashboardHandler) HandleUTMMedium(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetUTMMedium, "UTMMedium")
}

func (h *DashboardHandler) HandleEntryPages(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetEntryPages, "EntryPages")
}

func (h *DashboardHandler) HandleExitPages(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetExitPages, "ExitPages")
}

func (h *DashboardHandler) HandleTopPages(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetTopPages, "TopPages")
}

func (h *DashboardHandler) HandleEvents(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetEvents, "Events")
}

func (h *DashboardHandler) HandleBrowsers(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetBrowsers, "Browsers")
}

func (h *DashboardHandler) HandleOperatingSystems(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetOperatingSystems, "OperatingSystems")
}

func (h *DashboardHandler) HandleSources(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetSources, "Sources")
}

func (h *DashboardHandler) HandleCities(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetCities, "Cities")
}

func (h *DashboardHandler) HandleCountries(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetCountries, "Countries")
}

func (h *DashboardHandler) HandleDevices(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetDeviceSizes, "Devices")
}

func (h *DashboardHandler) HandleOnline(c echo.Context) error {
	return handleQuery(c, h.analyticsService.GetOnline, "Online")
}

func generateDateLabels(fromDate, toDate time.Time) []string {
	var dateLabels []string
	for d := fromDate; !d.After(toDate); d = d.AddDate(0, 0, 1) {
		dateLabels = append(dateLabels, d.Format("2006-01-02"))
	}

	return dateLabels
}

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
		c.Logger().Error(err)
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
			c.Logger().Error(err)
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
