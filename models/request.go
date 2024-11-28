package models

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"time"

	"github.com/Dimirolz/humble/payloads"
	"github.com/labstack/echo/v4"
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

func NewRequest(c echo.Context, body payloads.BodyPayload) (*Request, error) {

	err := validateUserAgent(c.Request().UserAgent())
	if err != nil {
		return nil, err
	}

	queryParams := parseQuery(body.Url)
	hostName, pathName := parseHost(body.Url)

	ip := c.RealIP()

	// TODO: delete after check
	fmt.Println("Real IP", ip)

	referrerHostname, referrerPathname := parseReferrer(body.Referrer)
	siteID, err := parseSiteID(body.SiteID)
	if err != nil {
		return nil, err
	}

	return &Request{
		SiteID:           siteID,
		UserAgent:        c.Request().UserAgent(),
		IP:               parseIP(ip),
		Hostname:         hostName,
		Pathname:         pathName,
		QueryParams:      queryParams,
		ReferrerHostname: referrerHostname,
		ReferrerPathname: referrerPathname,
		Timestamp:        time.Now(),
	}, nil
}
