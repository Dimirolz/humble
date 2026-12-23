package main

// URL hygiene (M11): the oracle's copy of the core's rule (core/hbcore/src/ingest.rs
// clean_path), applied to every tracker URL the harness sends. The generator's events hold canonical
// paths; payloadOf sends a noisy URL for each (a trailing slash, non-UTM query parameters, a fragment, an
// upper-case host), and CleanURL must map it back to the stored host and path, or the run stops. So the
// Go v3 store keeps exactly what the rule stores, and the differential checks the core's rule on every event.

import (
	"net/url"
	"strings"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

// CleanPath: percent-decoded path (left as sent if the decoding is not valid), trailing slashes merged
// ("/" stays), then the allow-listed query parameters (raw, in order; utm_* never), all others dropped.
func CleanPath(path, query string, keep []string) string {
	if path == "" {
		path = "/"
	}
	if p, err := url.PathUnescape(strings.ReplaceAll(path, "+", "%20")); err == nil && !strings.ContainsRune(p, 0) {
		path = p
	}
	for len(path) > 1 && strings.HasSuffix(path, "/") {
		path = path[:len(path)-1]
	}
	if len(keep) == 0 || query == "" {
		return path
	}
	var kept []string
	for _, kv := range strings.Split(query, "&") {
		k, _, _ := strings.Cut(kv, "=")
		if k == "" || strings.HasPrefix(k, "utm_") {
			continue
		}
		for _, x := range keep {
			if x == k {
				kept = append(kept, kv)
				break
			}
		}
	}
	if len(kept) == 0 {
		return path
	}
	return path + "?" + strings.Join(kept, "&")
}

// CleanURL: the stored host (lowercase) and path of a tracker URL, as the core's ingest computes them.
func CleanURL(raw string, keep []string) (host, path string) {
	rest := raw[strings.Index(raw, "://")+3:]
	if i := strings.IndexAny(rest, "#"); i >= 0 {
		rest = rest[:i]
	}
	hend := strings.IndexAny(rest, "/?")
	if hend < 0 {
		hend = len(rest)
	}
	host, rest = strings.ToLower(rest[:hend]), rest[hend:]
	p, q, _ := strings.Cut(rest, "?")
	return host, CleanPath(p, q, keep)
}

func mixHash(e *store.Event) uint64 {
	return mix(uint64(e.TS) ^ uint64(e.User[0])<<40 ^ uint64(e.User[5])<<48)
}

// noisyURL: the canonical page URL plus noise a browser adds, chosen per event from its time and visitor
// (the generator's random stream is not touched, so the events and every expectation stay as before).
func noisyURL(e *store.Event, utm []string) string {
	h := mixHash(e)
	host, path := e.Strs[store.DimHost], e.Strs[store.DimPath]
	if h%5 == 0 {
		host = strings.ToUpper(host[:1]) + host[1:]
	}
	if h%11 == 0 {
		host = strings.ToUpper(host)
	}
	if h%4 == 0 {
		path += "/"
	}
	if h%13 == 0 {
		path += "/"
	}
	q := append([]string(nil), utm...)
	if h%3 == 0 {
		q = append(q, "fbclid=IwAR"+string(rune('a'+h%26)))
	}
	if h%7 == 0 {
		q = append([]string{"ref=newsletter"}, q...)
	}
	if h%9 == 0 {
		q = append(q, "page=2")
	}
	u := "https://" + host + path
	if len(q) > 0 {
		u += "?" + strings.Join(q, "&")
	}
	if h%6 == 0 {
		u += "#comments"
	}
	if gh, gp := CleanURL(u, nil); gh != e.Strs[store.DimHost] || gp != e.Strs[store.DimPath] {
		panic("URL hygiene: " + u + " -> " + gh + gp + ", stored " + e.Strs[store.DimHost] + e.Strs[store.DimPath])
	}
	return u
}
