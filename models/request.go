package models

import (
	"errors"
	"net"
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

func parseQuery(uri string) url.Values {
	parsedURL, err := url.Parse(uri)
	if err != nil {
		return nil
	}
	return parsedURL.Query()
}

func parseHost(uri string) (string, string) {
	parsedURL, err := url.Parse(uri)
	if err != nil {
		return "", ""
	}
	return parsedURL.Hostname(), parsedURL.Path
}

func parseIP(userIP string) string {
	ip, _, err := net.SplitHostPort(userIP)
	if err != nil {
		return userIP
	}
	return ip
}

func NewRequest(r *http.Request, body map[string]any) (*Request, error) {

	err := validateUserAgent(r.UserAgent())
	if err != nil {
		return nil, err
	}

	queryParams := parseQuery(body["u"].(string))
	hostName, pathName := parseHost(body["u"].(string))

	// @TODO: fix this hack for fly.io for something more general
	ipStr := r.Header.Get("Fly-Client-Ip")
	if ipStr == "" {
		ipStr = r.RemoteAddr
	}

	referrerHostname, referrerPathname := parseReferrer(body["r"].(string))
	siteID, err := parseSiteID(body["d"].(string))
	if err != nil {
		return nil, err
	}

	return &Request{
		SiteID:           siteID,
		UserAgent:        r.UserAgent(),
		IP:               parseIP(ipStr),
		Hostname:         hostName,
		Pathname:         pathName,
		QueryParams:      queryParams,
		ReferrerHostname: referrerHostname,
		ReferrerPathname: referrerPathname,
		Timestamp:        time.Now(),
	}, nil
}
