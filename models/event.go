package models

import (
	"fmt"
	"math/rand"
	"net"
	"net/url"
	"strconv"
	"time"

	"github.com/dchest/siphash"
	"github.com/google/uuid"
	"github.com/jmoiron/sqlx"
	"github.com/marcboeker/go-duckdb"
	"github.com/mileusna/useragent"
	"github.com/oschwald/geoip2-golang"
)

// @TODO: we should get those from config. They should be static during the day.
var key0 = rand.Uint64()
var key1 = rand.Uint64()

type Event struct {
	EventType string
	UserID    duckdb.UUID
	SiteID    string
	SessionID duckdb.UUID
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
	Properties     string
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

// @TODO: move it to cache package
func searchForUserUUID(hash uint64, cache *sqlx.DB) uuid.UUID {
	hashStr := strconv.FormatUint(hash, 10)
	row := cache.QueryRow("SELECT uuid FROM user_cache WHERE hash = ?", hashStr)
	var userUUID string
	err := row.Scan(&userUUID)
	if err != nil {
		return uuid.Nil
	}
	return uuid.MustParse(userUUID)
}

// @TODO: move it to cache package
func insertUserUUID(hash uint64, userUUID uuid.UUID, cache *sqlx.DB) error {
	hashStr := strconv.FormatUint(hash, 10)
	_, err := cache.Exec("INSERT INTO user_cache (hash, uuid, delete_at) VALUES (?, ?, ?)", hashStr, userUUID.String(), time.Now().Add(time.Hour*24))
	if err != nil {
		fmt.Println("error inserting user id in cache", err)
		return err
	}
	return nil
}

func generateUserId(request *Request, cache *sqlx.DB) (duckdb.UUID, error) {
	// @TODO: should we check for the uuid with previous day's salt?
	hash := siphash.Hash(key0, key1, []byte(request.UserAgent+request.IP+"salt"+time.Now().Format("01.02.2006")))
	userUUID := searchForUserUUID(hash, cache)
	if userUUID == uuid.Nil {
		userUUID = uuid.New()
		err := insertUserUUID(hash, userUUID, cache)
		if err != nil {
			fmt.Println("error inserting user id in cache", err)
			return duckdb.UUID{}, err
		}
	}
	return duckdb.UUID(userUUID), nil
}

// @TODO: I'm pretty sure that NewPageview shouldn't return session. smells bad, but ok for now
func NewPageview(request *Request, cache *sqlx.DB, geoDB *geoip2.Reader) (*Session, *Event, error) {

	os, osVersion, browser, browserVersion, device := parseUserAgent(request.UserAgent)

	utmMedium, utmSource, utmCampaign, utmContent, utmTerm := parseUTM(request.QueryParams)

	userUUID, err := generateUserId(request, cache)
	if err != nil {
		fmt.Println("error generating user id", err)
		return nil, nil, err
	}

	record, err := geoDB.City(net.ParseIP(request.IP))
	if err != nil {
		fmt.Println("error getting geo data", err)
		return nil, nil, err
	}

	pageviewEvent := &Event{
		EventType: "pageview",
		UserID:    userUUID,
		SiteID:    request.SiteID,
		Timestamp: request.Timestamp,
		Pathname:  request.Pathname,
		Hostname:  request.Hostname,
		Country:   record.Country.IsoCode,
		// @TODO: not sure that using string is a good idea
		City:             record.City.Names["en"],
		ReferrerHostname: request.ReferrerHostname,
		ReferrerPathname: request.ReferrerPathname,
		OS:               os,
		OSVersion:        osVersion,
		Browser:          browser,
		BrowserVersion:   browserVersion,
		ScreenType:       device,
		Properties:       "",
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
	session, err := updateOrCreateSession(pageviewEvent, cache)

	if err != nil {
		fmt.Println("error updating or creating session", err)
		return nil, nil, err
	}

	pageviewEvent.SessionID = session.SessionID

	return session, pageviewEvent, nil
}
