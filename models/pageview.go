package models

import "time"

type Pageview struct {
	UserID    string
	SiteID    string
	SessionID string
	Timestamp time.Time
	// @NOTE: do we need duration for each Pageview, or session data is enough?
	Pathname         string
	Hostname         string
	Title            string
	Language         string
	Country          string
	City             string
	ReferrerHostname string
	ReferrerPathname string
	// @NOTE: do we need IconUrl for referrer in my DB? or should we fetch it on demand?
	// will see
	ReferrerIcon   string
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
