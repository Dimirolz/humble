// TODO: think about directory structure
package depot

import (
	"context"
	"database/sql"
	"database/sql/driver"

	"github.com/Dimirolz/humble/migrate"
	"github.com/jmoiron/sqlx"
	"github.com/marcboeker/go-duckdb"
	_ "github.com/mattn/go-sqlite3"
	"github.com/oschwald/geoip2-golang"
)

// TODO: better naming
type Depot struct {
	// Analytical DB
	// gpt had genius ideas to name it `analDB` :D
	aDB *sqlx.DB
	// DuckDB has appender that gives us the way to append many pageviews at once, fast.
	appender driver.Conn
	db       *sqlx.DB
	cache    *sqlx.DB
	geo      *geoip2.Reader
}

func (d *Depot) ADB() *sqlx.DB {
	return d.aDB
}

func (d *Depot) Appender() driver.Conn {
	return d.appender
}

func (d *Depot) DB() *sqlx.DB {
	return d.db
}

func (d *Depot) Cache() *sqlx.DB {
	return d.cache
}

func (d *Depot) Geo() *geoip2.Reader {
	return d.geo
}

func New() *Depot {
	d := &Depot{}
	db := initDB()
	d.db = db

	cache := initCache()
	d.cache = cache

	aDB, appender := initAnalyticalDB()
	d.aDB = aDB
	d.appender = appender

	geo := initGeoDB()
	d.geo = geo

	return d
}

func (d *Depot) Close() {
	d.db.Close()
	d.aDB.Close()
	d.appender.Close()
	d.cache.Close()
	d.geo.Close()
}

func initAnalyticalDB() (*sqlx.DB, driver.Conn) {
	connector, err := duckdb.NewConnector("duckdb.db", nil)
	if err != nil {
		panic(err)
	}

	conn, err := connector.Connect(context.Background())
	if err != nil {
		panic(err)
	}

	db := sql.OpenDB(connector)

	sqlxDB := sqlx.NewDb(db, "duckdb")

	err = migrate.MigrateDuckDB(sqlxDB)
	if err != nil {
		panic(err)
	}

	return sqlxDB, conn
}

// TODO: this should be customizable
// it really depends which geo service user wants
func initGeoDB() *geoip2.Reader {
	pathToGeoDB := "dbip-city.mmdb"
	geoDB, err := geoip2.Open(pathToGeoDB)
	if err != nil {
		panic(err)
	}
	defer geoDB.Close()

	return geoDB
}

func initCache() *sqlx.DB {
	// TODO: check that journal_mode is equal wal
	cache, err := sqlx.Open("sqlite3", "file:cache.db?mode=rwc&_journal_mode=WAL")
	if err != nil {
		panic(err)
	}
	err = migrate.MigrateCacheDB(cache)
	if err != nil {
		panic(err)
	}

	return cache
}

func initDB() *sqlx.DB {
	db, err := sqlx.Open("sqlite3", "file:sqlite.db?mode=rwc&_journal_mode=WAL")
	if err != nil {
		panic(err)
	}

	err = migrate.MigrateSQLiteDB(db)
	if err != nil {
		panic(err)
	}

	return db
}
