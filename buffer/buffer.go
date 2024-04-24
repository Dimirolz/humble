package buffer

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"time"

	"github.com/Dimirolz/humble/models"
)

type data struct {
	pageview *models.Pageview
	session  *models.Session
}

// @TODO: should I name it BufferStore?
type Buffer struct {
	db        *sql.DB
	workerCh  chan data
	pageviews []*models.Pageview
	sessions  []*models.Session
	// @TODO: implement gracefull shutdown. we should carefully flush all data
	ctx context.Context
}

func NewBuffer(db *sql.DB) *Buffer {
	// @TODO: should we make channel buffered? what is the size of the buffer?
	workerCh := make(chan data, 10_000)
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
	ticker := time.NewTicker(1 * time.Second)
	for {
		select {
		case <-ticker.C:
			if len(b.pageviews) > 0 {
				b.flushPageviews()
			}
			if len(b.sessions) > 0 {
				b.flushSessions()
			}
		case data := <-b.workerCh:
			b.pageviews = append(b.pageviews, data.pageview)
			b.sessions = append(b.sessions, data.session)
			if len(b.pageviews) > 1_000 {
				b.flushPageviews()
			}
			if len(b.sessions) > 1_000 {
				b.flushSessions()
			}
		case <-b.ctx.Done():
			return
		}
	}
}

func (b *Buffer) flushSessions() {
	start := time.Now()
	tx, err := b.db.Begin()
	if err != nil {
		log.Fatal(err)
		return
	}

	insertStmt := `INSERT INTO sessions (
			session_id, hostname, duration, pageviews, is_bounce, entry_page, exit_page, 
			site_id, user_id, country, city, screen_type, utm_medium, utm_source, 
			utm_campaign, utm_content, utm_term, os, os_version, browser, browser_version
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	for _, session := range b.sessions {
		_, err = tx.Exec(insertStmt,
			session.SessionID, session.Hostname, session.Duration, session.Pageviews, session.IsBounce, session.EntryPage, session.ExitPage,
			session.SiteID, session.UserID, session.Country, session.City, session.ScreenType, session.UTMMedium, session.UTMSource,
			session.UTMCampaign, session.UTMContent, session.UTMTerm, session.OS, session.OSVersion, session.Browser, session.BrowserVersion,
		)
		if err != nil {
			log.Fatal("Failed to insert session into database: ", err)
			return
		}
	}

	if err := tx.Commit(); err != nil {
		log.Fatal(err)
		return
	}

	fmt.Println(time.Since(start), len(b.sessions), "flushed sessions")
	b.sessions = []*models.Session{}
}

// @TODO: should return error
// @NOTE: should we use those props? we probably can save data inside struct?
func (b *Buffer) flushPageviews() {

	start := time.Now()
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
	for _, pageview := range b.pageviews {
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
		return
	}

	fmt.Println(time.Since(start), len(b.pageviews), "flushed pageviews")
	b.pageviews = []*models.Pageview{}
}

func (b *Buffer) AddData(pageview *models.Pageview, session *models.Session) {
	b.workerCh <- data{pageview: pageview, session: session}
}
