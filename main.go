package main

import (
	"fmt"
	"log"
	"net/http"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/handlers"
	"github.com/Dimirolz/humble/services"
	_ "github.com/mattn/go-sqlite3"
)

// @TODO: api versioning think about it
func main() {
	dp := depot.New()

	// @NOTE: for dev
	// err = SeedDuckDB(conn)
	// if err != nil {
	// 	panic(err)
	// }

	buffer := buffer.NewBuffer(dp.Appender(), dp.DB())
	mux := http.NewServeMux()

	ingestHandler := handlers.NewIngestHandler(dp.DB(), dp.Geo(), buffer, dp.Cache())
	authHandler := handlers.NewAuthHandler(dp.DB())
	analyticsService := services.NewAnalyticsService(dp.DB())
	dashboardHandler := handlers.NewDashboardHandler(analyticsService)

	// Define your routes
	mux.HandleFunc("POST /api/hit", ingestHandler.HandleIngest)
	mux.HandleFunc("GET /api/users", authHandler.HandleUsers)
	mux.HandleFunc("POST /api/users", authHandler.HandleCreateUser)
	mux.HandleFunc("POST /api/refresh", authHandler.HandleRefreshToken)
	mux.HandleFunc("POST /api/login", authHandler.HandleLogin)
	mux.HandleFunc("POST /api/logout", authHandler.HandleLogout)

	// Apply AuthMiddleware to dashboard handlers
	mux.HandleFunc("GET /api/pages", handlers.AuthMiddleware(dashboardHandler.HandlePages))
	mux.HandleFunc("GET /api/locations", handlers.AuthMiddleware(dashboardHandler.HandleLocations))
	mux.HandleFunc("GET /api/devices", handlers.AuthMiddleware(dashboardHandler.HandleDevices))
	mux.HandleFunc("GET /api/top-stats", handlers.AuthMiddleware(dashboardHandler.HandleTopStats))

	// Create the CORS middleware
	corsMiddleware := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

			if r.Method == "OPTIONS" {
				w.WriteHeader(http.StatusOK)
				return
			}

			next.ServeHTTP(w, r)
		})
	}

	// Wrap the entire mux with the CORS middleware
	corsHandler := corsMiddleware(mux)

	fmt.Println("Server is running on port 8080")
	err := http.ListenAndServe(":8080", corsHandler)
	if err != nil {
		log.Fatal(err)
	}
}
