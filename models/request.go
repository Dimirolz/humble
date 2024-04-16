package models

import "time"

// @TODO: change types for something better

type Request struct {
	SiteID           string
	UserID           string
	UserAgent        string
	IP               string
	Hostname         string
	Pathname         string
	ReferrerHostname string
	ReferrerPathname string
	Timestamp        time.Time
}
