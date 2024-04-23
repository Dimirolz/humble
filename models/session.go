package models

// @TODO: should we move shared fields (between pageview/sessions/events) to another struct?

type Session struct {
	Hostname  string
	SessionID string
	// @NOTE: how we are calculating duration?
	Duration int
	// @NOTE: do we need counting pageviews inside session?
	Pageviews      int
	IsBounce       bool
	EntryPage      string
	ExitPage       string
	SiteID         string
	UserID         string
	Language       string
	Country        string
	City           string
	ScreenType     string
	UTMMedium      string
	UTMSource      string
	UTMCampaign    string
	UTMContent     string
	UTMTerm        string
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
}

func updateOrCreateSession(request *Request, pageview *Pageview) (*Session, error) {
	// @TODO: stop there. should implement
	return nil, nil
}
