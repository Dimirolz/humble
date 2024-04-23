package buffer

import (
	"context"
	"database/sql"
	"log"
	"time"

	"github.com/Dimirolz/humble/models"
)

// @TODO: should I name it BufferStore?
type Buffer struct {
	db       *sql.DB
	workerCh chan *models.Pageview
	// @TODO: implement gracefull shutdown. we should carefully flush all data
	ctx context.Context
}

func NewBuffer(db *sql.DB) *Buffer {
	// @TODO: should we make channel buffered? what is the size of the buffer?
	workerCh := make(chan *models.Pageview)
	ctx := context.Background()
	store := Buffer{
		db:       db,
		workerCh: workerCh,
		ctx:      ctx,
	}

	store.start()

	return &store
}

func (b *Buffer) start() {
	go b.worker()
}

func (b *Buffer) worker() {
	pageviews := []*models.Pageview{}
	ticker := time.NewTicker(1 * time.Second)
	for {
		select {
		case <-ticker.C:
			if len(pageviews) > 0 {
				b.flush(pageviews)
			}
		case pageview := <-b.workerCh:
			pageviews = append(pageviews, pageview)
			if len(pageviews) > 10_000 {
				b.flush(pageviews)
			}
		case <-b.ctx.Done():
			return
		}
	}
}

// @TODO: should return error
// @NOTE: should we use those props? we probably can save data inside struct?
func (b *Buffer) flush(pageviews []*models.Pageview) {
	// @TODO: we should flush data to the database

	tx, err := b.db.Begin()
	if err != nil {
		log.Fatal(err)
		return
	}

	insertStmt := `INSERT INTO pageviews (
			user_id, site_id, session_id, timestamp, pathname, hostname, 
			country, city, referrer_hostname, referrer_pathname, os, os_version, 
			browser, browser_version, screen_type, utm_medium, utm_source, 
			utm_campaign, utm_content, utm_term
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	for _, pageview := range pageviews {
		_, err = tx.Exec(insertStmt,
			pageview.UserID, pageview.SiteID, pageview.SessionID, pageview.Timestamp, pageview.Pathname, pageview.Hostname,
			pageview.Country, pageview.City, pageview.ReferrerHostname, pageview.ReferrerPathname, pageview.OS, pageview.OSVersion,
			pageview.Browser, pageview.BrowserVersion, pageview.ScreenType, pageview.UTMMedium, pageview.UTMSource,
			pageview.UTMCampaign, pageview.UTMContent, pageview.UTMTerm,
		)
		if err != nil {
			log.Fatal("Failed to insert pageview into database: ", err)
			return
		}
	}

	if err := tx.Commit(); err != nil {
		log.Fatal(err)
	}
}

func (b *Buffer) AddPageview(pageview *models.Pageview) {
	b.workerCh <- pageview
}
