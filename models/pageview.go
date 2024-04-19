package models

import (
	"net/url"
	"time"

	"github.com/mileusna/useragent"
)

type Pageview struct {
	UserID    string
	SiteID    string
	SessionID string
	Timestamp time.Time
	// @NOTE: do we need duration for each Pageview, or session data is enough?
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

func NewPageview(request *Request) (*Pageview, error) {

	os, osVersion, browser, browserVersion, device := parseUserAgent(request.UserAgent)

	utmMedium, utmSource, utmCampaign, utmContent, utmTerm := parseUTM(request.QueryParams)

	return &Pageview{
		UserID:    "hashed user",
		SiteID:    request.SiteID,
		SessionID: "we should get session from somewhere",
		Timestamp: request.Timestamp,
		Pathname:  request.Pathname,
		Hostname:  request.Hostname,
		// @TODO: get this data later
		// Country:          request.Country,
		// City:             request.City,
		ReferrerHostname: request.ReferrerHostname,
		ReferrerPathname: request.ReferrerPathname,
		// @NOTE: do we need IconUrl for referrer in my DB? or should we fetch it on demand?
		// will see
		OS:             os,
		OSVersion:      osVersion,
		Browser:        browser,
		BrowserVersion: browserVersion,
		ScreenType:     device,
		UTMMedium:      utmMedium,
		UTMSource:      utmSource,
		UTMCampaign:    utmCampaign,
		UTMContent:     utmContent,
		UTMTerm:        utmTerm,
	}, nil
}
