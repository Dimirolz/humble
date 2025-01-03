package main

import (
	"embed"
	"io/fs"
	"net/http"
	"time"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/handlers"
	"github.com/Dimirolz/humble/services"
	"github.com/labstack/echo/v4"
	"github.com/labstack/echo/v4/middleware"
	_ "github.com/mattn/go-sqlite3"
)

//go:embed frontend/dist
var embeddedFiles embed.FS

//go:embed script.js
var analyticsScript string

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
	e.HTTPErrorHandler = func(err error, c echo.Context) {
		he, ok := err.(*echo.HTTPError)
		if ok {
			if he.Internal != nil {
				c.Logger().Error(he.Internal)
			}
			c.JSON(he.Code, echo.Map{"message": he.Message})
		} else {
			c.Logger().Error(err)
			c.JSON(http.StatusInternalServerError, echo.Map{"message": "Internal server error"})
		}
	}

	// TODO: I'm not sure about sending everywhere directly depot
	ingestHandler := handlers.NewIngestHandler(dp, buffer)
	authHandler := handlers.NewAuthHandler(dp)
	analyticsService := services.NewAnalyticsService(dp.ADB())
	dashboardHandler := handlers.NewDashboardHandler(analyticsService)
	websiteHandler := handlers.NewWebsiteHandler(dp)

	apiGroup := e.Group("/api")
	apiGroup.POST("/hit", ingestHandler.HandleIngest)

	authGroup := apiGroup.Group("")
	authGroup.POST("/users", authHandler.HandleCreateUser)
	authGroup.POST("/login", authHandler.HandleLogin)
	authGroup.POST("/logout", authHandler.HandleLogout)
	authGroup.POST("/logout/all", authHandler.HandleLogoutAll)

	// Add website routes with auth middleware
	websiteGroup := apiGroup.Group("")
	websiteGroup.Use(handlers.AuthMiddleware)
	websiteGroup.POST("/websites", websiteHandler.HandleCreateWebsite)
	websiteGroup.GET("/websites", websiteHandler.HandleGetWebsites)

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

	// Add script route before other static routes
	e.GET("/script.js", func(c echo.Context) error {
		c.Response().Header().Set("Content-Type", "application/javascript")
		c.Response().Header().Set("Cache-Control", "public, max-age=3600")
		c.Response().Header().Set("Access-Control-Allow-Origin", "*")
		c.Response().Header().Set("Access-Control-Allow-Methods", "GET")
		c.Response().Header().Set("Access-Control-Allow-Headers", "Content-Type")
		return c.String(http.StatusOK, analyticsScript)
	})

	// Serve embedded static files
	fsys, err := fs.Sub(embeddedFiles, "frontend/dist")
	if err != nil {
		e.Logger.Fatal(err)
	}

	// Serve static files
	staticHandler := echo.WrapHandler(http.FileServer(http.FS(fsys)))
	e.GET("/static/*", staticHandler)
	e.GET("/icons/*", staticHandler)
	e.GET("/fonts/*", staticHandler)
	e.GET("/flags/*", staticHandler)

	// Serve index.html for all other routes
	e.GET("/*", func(c echo.Context) error {
		index, err := fsys.Open("index.html")
		if err != nil {
			return err
		}
		defer index.Close()
		return c.Stream(http.StatusOK, "text/html", index)
	})

	// TODO: consider HTTPS by default with autoTls
	e.Logger.Fatal(e.Start(":8080"))
}
