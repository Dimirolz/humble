package main

import (
	"time"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/handlers"
	"github.com/Dimirolz/humble/services"
	"github.com/labstack/echo/v4"
	"github.com/labstack/echo/v4/middleware"
	_ "github.com/mattn/go-sqlite3"
)

// @TODO: api versioning think about it
func main() {
	dp := depot.New()

	// err := SeedDuckDB(dp.Appender())
	// if err != nil {
	// 	panic(err)
	// }

	buffer := buffer.NewBuffer(dp)
	e := echo.New()
	e.Use(middleware.BodyLimit("2M"))
	e.Use(middleware.CORSWithConfig(middleware.CORSConfig{
		AllowOrigins:     []string{"http://localhost:3000"},
		AllowCredentials: true,
		AllowHeaders:     []string{echo.HeaderOrigin, echo.HeaderContentType, echo.HeaderAccept},
	}))
	// TODO: check that this is working
	e.Use(middleware.TimeoutWithConfig(middleware.TimeoutConfig{
		ErrorMessage: "Timeout",
		Timeout:      30 * time.Second,
	}))

	// Add database to context
	e.Use(func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			c.Set("db", dp.DB())
			return next(c)
		}
	})

	// TODO: I'm not sure about sending everywhere directly depot
	ingestHandler := handlers.NewIngestHandler(dp, buffer)
	authHandler := handlers.NewAuthHandler(dp)
	analyticsService := services.NewAnalyticsService(dp.ADB())
	dashboardHandler := handlers.NewDashboardHandler(analyticsService)

	apiGroup := e.Group("/api")
	apiGroup.POST("/hit", ingestHandler.HandleIngest)

	authGroup := apiGroup.Group("")
	authGroup.POST("/users", authHandler.HandleCreateUser)
	authGroup.POST("/login", authHandler.HandleLogin)
	authGroup.POST("/logout", authHandler.HandleLogout)
	authGroup.POST("/logout/all", authHandler.HandleLogoutAll)

	dashboardGroup := apiGroup.Group("")
	// Apply AuthMiddleware to dashboard handlers
	dashboardGroup.Use(handlers.AuthMiddleware)
	dashboardGroup.GET("/entry-pages", dashboardHandler.HandleEntryPages)
	dashboardGroup.GET("/exit-pages", dashboardHandler.HandleExitPages)
	dashboardGroup.GET("/top-pages", dashboardHandler.HandleTopPages)
	dashboardGroup.GET("/events", dashboardHandler.HandleEvents)
	dashboardGroup.GET("/operating-systems", dashboardHandler.HandleOperatingSystems)
	dashboardGroup.GET("/browsers", dashboardHandler.HandleBrowsers)
	dashboardGroup.GET("/utm-campaigns", dashboardHandler.HandleUTMCampaigns)
	dashboardGroup.GET("/utm-sources", dashboardHandler.HandleUTMSources)
	dashboardGroup.GET("/utm-content", dashboardHandler.HandleUTMContent)
	dashboardGroup.GET("/utm-terms", dashboardHandler.HandleUTMTerms)
	dashboardGroup.GET("/utm-medium", dashboardHandler.HandleUTMMedium)
	dashboardGroup.GET("/sources", dashboardHandler.HandleSources)
	dashboardGroup.GET("/cities", dashboardHandler.HandleCities)
	dashboardGroup.GET("/online", dashboardHandler.HandleOnline)
	dashboardGroup.GET("/countries", dashboardHandler.HandleCountries)
	dashboardGroup.GET("/devices", dashboardHandler.HandleDevices)
	dashboardGroup.GET("/top-stats", dashboardHandler.HandleTopStats)

	// TODO: consider HTTPS by default with autoTls
	e.Logger.Fatal(e.Start(":8080"))
}
