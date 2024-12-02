package buffer

import (
	"context"
	"database/sql/driver"
	"fmt"
	"time"

	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/models"
	"github.com/google/uuid"
	"github.com/jmoiron/sqlx"
	"github.com/marcboeker/go-duckdb"
)

type data struct {
	pageview *models.Pageview
	session  *models.Session
}

// @TODO: should I name it BufferStore?
type Buffer struct {
	conn            driver.Conn
	db              *sqlx.DB
	workerCh        chan data
	pageviews       []*models.Pageview
	newSessions     []*models.Session
	updatedSessions []*models.Session
	// @TODO: implement gracefull shutdown. we should carefully flush all data
	ctx context.Context
}

func NewBuffer(dp *depot.Depot) *Buffer {
	// @TODO: should we make channel buffered? what is the size of the buffer?
	// @NOTE: buffer helps a lot. but how much memory it's eating?
	workerCh := make(chan data, 10_000)
	ctx := context.Background()
	store := Buffer{
		conn:     dp.Appender(),
		db:       dp.ADB(),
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
			if len(b.newSessions) > 0 {
				b.flushNewSessions()
			}
			if len(b.updatedSessions) > 0 {
				b.flushUpdatedSessions()
			}
		case data := <-b.workerCh:
			b.pageviews = append(b.pageviews, data.pageview)
			if data.session.IsUpdated {
				b.updatedSessions = append(b.updatedSessions, data.session)
			} else {
				b.newSessions = append(b.newSessions, data.session)
			}
			if len(b.pageviews) > 1_000 {
				b.flushPageviews()
			}
			if len(b.newSessions) > 1_000 {
				b.flushNewSessions()
			}
			if len(b.updatedSessions) > 1_000 {
				b.flushUpdatedSessions()
			}
		case <-b.ctx.Done():
			return
		}
	}
}

func (b *Buffer) flushUpdatedSessions() {
	start := time.Now()

	tx, err := b.db.BeginTx(b.ctx, nil)
	if err != nil {
		panic(err) // @TODO: handle error appropriately in production code
	}

	stmt, err := tx.PrepareContext(b.ctx, `UPDATE sessions SET 
		pageviews = pageviews + 1, exit_page = ?, duration = epoch(? - start), is_bounce = ?
		WHERE session_id = ?`)
	if err != nil {
		tx.Rollback()
		panic(err) // @TODO: handle error appropriately in production code
	}
	defer stmt.Close()

	for _, session := range b.updatedSessions {
		// @TODO: looks like a papercut
		sessionID, err := uuid.Parse(models.ToString(session.SessionID))
		if err != nil {
			fmt.Println("error parsing sessionID", err)
			panic(err)
		}
		_, err = stmt.ExecContext(b.ctx,
			session.ExitPage, session.PageviewTimestamp, session.IsBounce, sessionID,
		)
		if err != nil {
			tx.Rollback()
			panic(err) // @TODO: handle error appropriately in production code
		}
	}

	err = tx.Commit()
	if err != nil {
		tx.Rollback()
		panic(err) // @TODO: handle error appropriately in production code
	}

	fmt.Println("flushUpdatedSessions", len(b.updatedSessions), time.Since(start))
	b.updatedSessions = []*models.Session{}
}

func (b *Buffer) flushNewSessions() {
	start := time.Now()

	appender, err := duckdb.NewAppenderFromConn(b.conn, "", "sessions")
	if err != nil {
		panic(err)
	}

	for _, session := range b.newSessions {
		err := appender.AppendRow(
			session.SessionID, session.Hostname, session.Duration, session.Start, session.Pageviews, session.IsBounce, session.EntryPage, session.ExitPage,
			session.SiteID, session.UserID, session.Country, session.City, session.ScreenType, session.UTMMedium, session.UTMSource,
			session.UTMCampaign, session.UTMContent, session.UTMTerm, session.OS, session.OSVersion, session.Browser, session.BrowserVersion,
		)

		if err != nil {
			panic(err)
		}
	}

	// @NOTE: should move it to defer? But currently I need bench it
	err = appender.Close()
	if err != nil {
		panic(err)
	}

	fmt.Println("flushNewSessions", len(b.newSessions), time.Since(start))
	b.newSessions = []*models.Session{}
}

// @TODO: should return error
func (b *Buffer) flushPageviews() {

	start := time.Now()

	appender, err := duckdb.NewAppenderFromConn(b.conn, "", "pageviews")
	if err != nil {
		panic(err)
	}

	for _, pageview := range b.pageviews {
		err := appender.AppendRow(
			pageview.UserID, pageview.SiteID, pageview.SessionID, pageview.Timestamp, pageview.Pathname, pageview.Hostname,
			pageview.Country, pageview.City, pageview.ReferrerHostname, pageview.ReferrerPathname, pageview.OS, pageview.OSVersion,
			pageview.Browser, pageview.BrowserVersion, pageview.ScreenType, pageview.UTMMedium, pageview.UTMSource,
			pageview.UTMCampaign, pageview.UTMContent, pageview.UTMTerm,
		)

		if err != nil {
			panic(err)
		}
	}

	err = appender.Close()
	if err != nil {
		panic(err)
	}

	fmt.Println("flushPageviews", len(b.pageviews), time.Since(start))
	b.pageviews = []*models.Pageview{}

}

func (b *Buffer) AddData(pageview *models.Pageview, session *models.Session) {
	b.workerCh <- data{pageview: pageview, session: session}
}
