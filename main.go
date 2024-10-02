package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net/http"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/handlers"
	"github.com/Dimirolz/humble/migrate"
	"github.com/Dimirolz/humble/services"
	"github.com/marcboeker/go-duckdb"
	_ "github.com/mattn/go-sqlite3"
	"github.com/oschwald/geoip2-golang"
)

// @TODO: api versioning think about it
func main() {
	sqliteDB, err := sql.Open("sqlite3", "sqlite.db")
	if err != nil {
		log.Fatal(err)
	}

	err = migrate.MigrateSQLiteDB(sqliteDB)
	if err != nil {
		log.Fatal(err)
	}

	cacheDB, err := sql.Open("sqlite3", "file:cache.db?cache=shared&mode=rwc&_journal_mode=WAL")
	if err != nil {
		log.Fatal(err)
	}
	_, err = cacheDB.Exec("PRAGMA journal_mode=WAL;")
	if err != nil {
		log.Fatal(err)
	}

	err = migrate.MigrateCacheDB(cacheDB)
	if err != nil {
		log.Fatal(err)
	}

	err = migrate.MigrateCacheDB(cacheDB)
	if err != nil {
		log.Fatal(err)
	}

	// @TODO: continue there. fly fails to run the file

	// pathToGeoDB := "/usr/local/share/dbip-city.mmdb"
	pathToGeoDB := "dbip-city.mmdb"
	geoDB, err := geoip2.Open(pathToGeoDB)
	if err != nil {
		log.Fatal(err)
	}
	defer geoDB.Close()

	connector, err := duckdb.NewConnector("duckdb.db", nil)
	if err != nil {
		panic(err)
	}

	conn, err := connector.Connect(context.Background())
	if err != nil {
		panic(err)
	}
	defer conn.Close()

	db := sql.OpenDB(connector)
	defer db.Close()

	err = migrate.MigrateDuckDB(db)
	if err != nil {
		panic(err)
	}

	// @NOTE: for dev
	// err = SeedDuckDB(conn)
	// if err != nil {
	// 	panic(err)
	// }

	buffer := buffer.NewBuffer(conn, db)
	mux := http.NewServeMux()

	ingestHandler := handlers.NewIngestHandler(db, geoDB, buffer, cacheDB)
	authHandler := handlers.NewAuthHandler(sqliteDB)
	analyticsService := services.NewAnalyticsService(db)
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
	err = http.ListenAndServe(":8080", corsHandler)
	if err != nil {
		log.Fatal(err)
	}
}
