package models

import (
	"math/rand"
	"net"
	"net/url"
	"time"

	"github.com/dchest/siphash"
	badger "github.com/dgraph-io/badger/v4"
	"github.com/mileusna/useragent"
	"github.com/oschwald/geoip2-golang"
)

// @TODO: we should get those from config. They should be static during the day.
var key0 = rand.Uint64()
var key1 = rand.Uint64()

type Pageview struct {
	UserID    int64
	SiteID    string
	SessionID uint32
	Timestamp time.Time
	// @NOTE: do we need duration for each Pageview, or session data is enough?
	// @TODO: what is there reasoning behind Pathname and Hostname in Pageview?
	// currenlty looks like data duplication with EntryPage in sessions
	Pathname         string
	Hostname         string
	Country          string
	City             string
	ReferrerHostname string
	ReferrerPathname string
	// @NOTE: do we need IconUrl for referrer in my DB? or should we fetch it on demand?
	// will see
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
	ScreenType     string
	UTMMedium      string
	UTMSource      string
	UTMCampaign    string
	UTMContent     string
	UTMTerm        string
}

// @TODO: move it to user agent module
func parseDevice(ua useragent.UserAgent) string {
	device := ""
	if ua.Mobile {
		device = "mobile"
	} else if ua.Tablet {
		device = "tablet"
	} else if ua.Desktop {
		device = "desktop"
	} else {
		device = "unknown"
	}
	return device
}

func parseUserAgent(userAgent string) (string, string, string, string, string) {
	ua := useragent.Parse(userAgent)
	os := ua.OS
	osVersion := ua.OSVersion
	browser := ua.Name
	browserVersion := ua.Version
	device := parseDevice(ua)
	return os, osVersion, browser, browserVersion, device
}

func parseUTM(query url.Values) (string, string, string, string, string) {
	utmMedium := query.Get("utm_medium")
	utmSource := query.Get("utm_source")
	utmCampaign := query.Get("utm_campaign")
	utmContent := query.Get("utm_content")
	utmTerm := query.Get("utm_term")
	return utmMedium, utmSource, utmCampaign, utmContent, utmTerm
}

func generateUserId(request *Request) uint64 {
	return siphash.Hash(key0, key1, []byte(request.UserAgent+request.IP+"salt"+time.Now().Format("01.02.2006")))
}

// @TODO: I'm pretty sure that NewPageview shouldn't return session. smells bad, but ok for now
func NewPageview(request *Request, cache *badger.DB, geoDB *geoip2.Reader) (*Session, *Pageview, error) {

	os, osVersion, browser, browserVersion, device := parseUserAgent(request.UserAgent)

	utmMedium, utmSource, utmCampaign, utmContent, utmTerm := parseUTM(request.QueryParams)

	// @TODO: there should be two steps
	// 1. We are getting hash
	// 2. By hash we are searching in cache map (badger)
	// 3. If we didn't find it, we are creating it
	userId := generateUserId(request)

	record, err := geoDB.City(net.ParseIP(request.IP))
	if err != nil {
		return nil, nil, err
	}

	// {"hash": "random_user_id"}
	// userMap[hash] => random_user_id

	// @TODO: this is the problem in go/sql do not support uint64 with high bit
	pageview := &Pageview{
		UserID:           int64(userId),
		SiteID:           request.SiteID,
		Timestamp:        request.Timestamp,
		Pathname:         request.Pathname,
		Hostname:         request.Hostname,
		Country:          record.Country.Names["en"],
		City:             record.City.Names["en"],
		ReferrerHostname: request.ReferrerHostname,
		ReferrerPathname: request.ReferrerPathname,
		OS:               os,
		OSVersion:        osVersion,
		Browser:          browser,
		BrowserVersion:   browserVersion,
		ScreenType:       device,
		UTMMedium:        utmMedium,
		UTMSource:        utmSource,
		UTMCampaign:      utmCampaign,
		UTMContent:       utmContent,
		UTMTerm:          utmTerm,
	}

	// @TODO: i have no idea currently how to refactor it
	// it can result with updatedSession or createdSession
	// what is the best design for such things?
	// newSession, oldSession
	// session, isUpdated - as a field?
	session, err := updateOrCreateSession(pageview, cache)

	if err != nil {
		return nil, nil, err
	}

	pageview.SessionID = session.SessionID

	return session, pageview, nil
}
