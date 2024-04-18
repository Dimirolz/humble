package models

import (
	"errors"
	"net/http"
	"net/url"
	"time"
)

// @TODO: change types for something better
// @TODO: to be fair, I'm not sure that I need this struct
// @TODO: we can immediatly try to create a new Pageview
type Request struct {
	SiteID           string
	UserAgent        string
	IP               string
	Hostname         string
	Pathname         string
	ReferrerHostname string
	ReferrerPathname string
	QueryParams      url.Values
	Timestamp        time.Time
}

func validateUserAgent(ua string) error {
	// @TODO: validate
	return nil
}

func parseReferrer(referrer string) (string, string) {
	if referrer == "" {
		return "", ""
	}
	parsedURL, err := url.Parse(referrer)
	if err != nil {
		return "", ""
	}
	return parsedURL.Hostname(), parsedURL.Path
}

func parseSiteID(siteID string) (string, error) {
	if siteID == "" {
		return "", errors.New("siteID is required")
	}
	return siteID, nil
}

func NewRequest(r *http.Request, body map[string]any) (*Request, error) {

	err := validateUserAgent(r.UserAgent())
	if err != nil {
		return nil, err
	}

	referrerHostname, referrerPathname := parseReferrer(body["r"].(string))
	siteID, err := parseSiteID(body["d"].(string))
	if err != nil {
		return nil, err
	}

	return &Request{
		SiteID:    siteID,
		UserAgent: r.UserAgent(),
		IP:        r.RemoteAddr,
		// @TODO: fix this. we should use body for this. and send with the request
		Hostname:         r.URL.Host,
		QueryParams:      r.URL.Query(),
		Pathname:         r.URL.Path,
		ReferrerHostname: referrerHostname,
		ReferrerPathname: referrerPathname,
		Timestamp:        time.Now(),
	}, nil
}
