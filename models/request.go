package models

import (
	"net/http"
	"time"
)

// @TODO: change types for something better

type Request struct {
	SiteID string
	// @TODO: feels like this is not the place for UserID yet
	UserID           string
	UserAgent        string
	IP               string
	Hostname         string
	Pathname         string
	ReferrerHostname string
	ReferrerPathname string
	Timestamp        time.Time
}

func validateUserAgent(ua string) error {
	// @TODO: validate
	return nil
}

func NewRequest(r *http.Request) (*Request, error) {

	err := validateUserAgent(r.UserAgent())
	if err != nil {
		return nil, err
	}

	return &Request{
		SiteID: "get from request body",
		// @TODO: feels like this is not the place for UserID yet
		UserID:           "remove this field from struct later",
		UserAgent:        r.UserAgent(),
		IP:               r.RemoteAddr,
		Hostname:         r.URL.Host,
		Pathname:         r.URL.Path,
		ReferrerHostname: r.Referer(),
		ReferrerPathname: r.Referer(),
		Timestamp:        time.Now(),
	}, nil
}
