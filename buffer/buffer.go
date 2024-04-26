package buffer

import (
	"context"
	"database/sql/driver"
	"fmt"
	"time"

	"github.com/Dimirolz/humble/models"
	"github.com/marcboeker/go-duckdb"
)

type data struct {
	pageview *models.Pageview
	session  *models.Session
}

// @TODO: should I name it BufferStore?
type Buffer struct {
	conn      driver.Conn
	workerCh  chan data
	pageviews []*models.Pageview
	sessions  []*models.Session
	// @TODO: implement gracefull shutdown. we should carefully flush all data
	ctx context.Context
}

func NewBuffer(conn driver.Conn) *Buffer {
	// @TODO: should we make channel buffered? what is the size of the buffer?
	// @NOTE: buffer helps a lot. but how much memory it's eating?
	workerCh := make(chan data, 10_000)
	ctx := context.Background()
	store := Buffer{
		conn:     conn,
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

// @TODO: we should use fast appender for new sessions
// and slow transaction+update for older sessions
func (b *Buffer) flushSessions() {
	start := time.Now()
	appender, err := duckdb.NewAppenderFromConn(b.conn, "", "sessions")
	if err != nil {
		panic(err)
	}

	for _, session := range b.sessions {
		err := appender.AppendRow(
			session.SessionID, session.Hostname, session.Duration, session.Pageviews, session.IsBounce, session.EntryPage, session.ExitPage,
			session.SiteID, session.UserID, session.Country, session.City, session.ScreenType, session.UTMMedium, session.UTMSource,
			session.UTMCampaign, session.UTMContent, session.UTMTerm, session.OS, session.OSVersion, session.Browser, session.BrowserVersion,
		)

		if err != nil {
			panic(err)
		}
	}

	// @NOTE: maybe better to call .Close than Flush?
	// @NOTE: should move it to defer? But currently I need bench it
	err = appender.Close()
	if err != nil {
		panic(err)
	}

	fmt.Println(time.Since(start), len(b.sessions), "flushed sessions")
	b.sessions = []*models.Session{}
}

// @TODO: should return error
// @NOTE: should we use those props? we probably can save data inside struct?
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

	fmt.Println(time.Since(start), len(b.pageviews), "flushed pageviews")
	b.pageviews = []*models.Pageview{}
}

func (b *Buffer) AddData(pageview *models.Pageview, session *models.Session) {
	b.workerCh <- data{pageview: pageview, session: session}
}
