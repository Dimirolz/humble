// cforacle: the serverless spike's test driver. It generates the v3 event stream (CF variant: no
// session crosses midnight), turns each event into a real tracker request for the Worker's HTTP
// ingest, builds the Go v3 store from the same events as the oracle, generates random queries and
// compares result files.
//
//	cforacle load    -rows N -url URL [-c 32] [-compact day|end|none] [-bulk 0]
//	cforacle oracle  -rows N -queries Q.json -out R.json [-rollups=true]
//	cforacle queries -n 300 -seed 1 -out Q.json
//	cforacle compare A.json B.json
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

func die(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: cforacle load|oracle|queries|compare ...")
		os.Exit(2)
	}
	cmd := os.Args[1]
	fl := flag.NewFlagSet(cmd, flag.ExitOnError)
	rows := fl.Int("rows", 100_000, "pageviews over the 42 generated days")
	url := fl.String("url", "http://127.0.0.1:8787", "Worker base URL")
	conc := fl.Int("c", 32, "concurrent requests")
	compact := fl.String("compact", "day", "when to trigger compaction during load: day (after each generated day), end, none")
	bulk := fl.Int("bulk", 0, "test mode: send N events per request to /api/test/bulk instead of one tracker request each")
	qf := fl.String("queries", "", "query file")
	out := fl.String("out", "/dev/stdout", "output file")
	rollups := fl.Bool("rollups", true, "oracle: use v3 rollups")
	n := fl.Int("n", 300, "number of random queries")
	seed := fl.Uint64("seed", 1, "random seed")
	token := fl.String("token", "test-token", "owner token")
	fl.Parse(os.Args[2:])
	switch cmd {
	case "load":
		die(load(*rows, *url, *conc, *compact, *bulk, *token))
	case "oracle":
		die(runOracle(*rows, *qf, *out, *rollups))
	case "queries":
		die(writeJSON(*out, randomQueries(*n, *seed)))
	case "worker":
		die(runWorker(*url, *qf, *out, *rollups, *token))
	case "compare":
		die(compare(fl.Arg(0), fl.Arg(1)))
	case "events":
		die(dumpEvents(*rows, *out))
	default:
		die(fmt.Errorf("unknown command %q", cmd))
	}
}

func writeJSON(path string, v any) error {
	b, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(b, '\n'), 0o644)
}

// ---------------------------------------------------------------- tracker requests

var osTmpl = map[string]string{
	"Windows":  "Windows NT %s; Win64; x64",
	"Android":  "Linux; Android %s; K",
	"iOS":      "iPhone; CPU iPhone OS %s like Mac OS X",
	"macOS":    "Macintosh; Intel Mac OS X %s",
	"Linux":    "X11; Linux x86_64",
	"ChromeOS": "X11; CrOS x86_64 %s",
}

var brTmpl = map[string]string{
	"Chrome":           "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%s Safari/537.36",
	"Edge":             "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/%s",
	"Opera":            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/%s",
	"Samsung Internet": "AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/%s Chrome/130.0.0.0 Mobile Safari/537.36",
	"Yandex":           "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 YaBrowser/%s Safari/537.36",
	"Brave":            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Brave/%s",
	"Firefox":          "Gecko/20100101 Firefox/%s",
	"Safari":           "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/%s Safari/605.1.15",
}

// UA builds a user agent the core's parser maps back to exactly these fields.
func UA(e *store.Event) string {
	osv := e.Strs[store.DimOSVersion]
	osName := e.Strs[store.DimOS]
	if osName == "iOS" || osName == "macOS" {
		osv = strings.ReplaceAll(osv, ".", "_")
	}
	o := osTmpl[osName]
	if strings.Contains(o, "%s") {
		o = fmt.Sprintf(o, osv)
	}
	return "Mozilla/5.0 (" + o + ") " + fmt.Sprintf(brTmpl[e.Strs[store.DimBrowser]], e.Strs[store.DimBrowserVersion])
}

// IP is unique per generated visitor (the generator's ids already rotate daily).
func IP(e *store.Event) string {
	h := hex.EncodeToString(e.User[:12])
	return fmt.Sprintf("2001:db8:%s:%s:%s:%s:%s:%s", h[0:4], h[4:8], h[8:12], h[12:16], h[16:20], h[20:24])
}

type Payload struct {
	D string `json:"d"`
	U string `json:"u"`
	R string `json:"r,omitempty"`
	S string `json:"s,omitempty"`
	N string `json:"n,omitempty"`
	P string `json:"p,omitempty"`
}

func payloadOf(e *store.Event) Payload {
	u := "https://" + e.Strs[store.DimHost] + e.Strs[store.DimPath]
	var q []string
	for _, k := range []struct {
		name string
		dim  int
	}{{"utm_medium", store.DimUTMMedium}, {"utm_source", store.DimUTMSource}, {"utm_campaign", store.DimUTMCampaign}, {"utm_content", store.DimUTMContent}, {"utm_term", store.DimUTMTerm}} {
		if v := e.Strs[k.dim]; v != "" {
			q = append(q, k.name+"="+v)
		}
	}
	if len(q) > 0 {
		u += "?" + strings.Join(q, "&")
	}
	p := Payload{D: e.Site, U: u, S: e.Strs[store.DimDevice]}
	if e.Strs[store.DimRefHost] != "" {
		p.R = "https://" + e.Strs[store.DimRefHost] + e.Strs[store.DimRefPath]
	}
	if e.Type == store.TypeCustom {
		p.N = e.Strs[store.DimEventName]
		p.P = e.Strs[store.DimProps]
	}
	return p
}

// BulkItem is one request's facts for the test-mode bulk endpoint (same fields the Worker takes
// from a real request: body, UA, IP, request.cf geo, clock).
type BulkItem struct {
	Body    string `json:"body"`
	UA      string `json:"ua"`
	IP      string `json:"ip"`
	Country string `json:"country"`
	City    string `json:"city"`
	TS      int64  `json:"ts"`
}

func load(rows int, url string, conc int, compact string, bulk int, token string) error {
	client := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: conc * 2}, Timeout: 5 * time.Minute}
	var sent, failed atomic.Int64
	t0 := time.Now()
	post := func(req *http.Request) {
		resp, err := client.Do(req)
		if err != nil {
			failed.Add(1)
			fmt.Fprintln(os.Stderr, "post:", err)
			return
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			failed.Add(1)
			if failed.Load() < 10 {
				fmt.Fprintln(os.Stderr, "status", resp.StatusCode, string(b))
			}
		}
	}
	doCompact := func() error {
		for i := 0; i < 1000; i++ {
			req, _ := http.NewRequest("POST", url+"/api/compact", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			resp, err := client.Do(req)
			if err != nil {
				return err
			}
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != 200 {
				return fmt.Errorf("compact: %d %s", resp.StatusCode, b)
			}
			var r struct {
				More bool `json:"more"`
			}
			json.Unmarshal(b, &r)
			if !r.More {
				return nil
			}
		}
		return fmt.Errorf("compaction did not finish")
	}
	day := 0
	err := Walk(rows, func(batch []store.Event) error {
		jobs := make(chan *http.Request, conc*2)
		var wg sync.WaitGroup
		for w := 0; w < conc; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for r := range jobs {
					post(r)
				}
			}()
		}
		if bulk > 0 {
			for i := 0; i < len(batch); i += bulk {
				var items []BulkItem
				for j := i; j < min(i+bulk, len(batch)); j++ {
					e := &batch[j]
					body, _ := json.Marshal(payloadOf(e))
					items = append(items, BulkItem{string(body), UA(e), IP(e), e.Strs[store.DimCountry], e.Strs[store.DimCity], e.TS})
				}
				b, _ := json.Marshal(items)
				req, _ := http.NewRequest("POST", url+"/api/test/bulk", bytes.NewReader(b))
				req.Header.Set("Authorization", "Bearer "+token)
				jobs <- req
				sent.Add(int64(len(items)))
			}
		} else {
			for i := range batch {
				e := &batch[i]
				body, _ := json.Marshal(payloadOf(e))
				req, _ := http.NewRequest("POST", url+"/api/event", bytes.NewReader(body))
				req.Header.Set("Content-Type", "text/plain")
				req.Header.Set("User-Agent", UA(e))
				req.Header.Set("X-Test-IP", IP(e))
				req.Header.Set("X-Test-Country", e.Strs[store.DimCountry])
				req.Header.Set("X-Test-City", e.Strs[store.DimCity])
				req.Header.Set("X-Test-Time", fmt.Sprint(e.TS))
				jobs <- req
				sent.Add(1)
			}
		}
		close(jobs)
		wg.Wait()
		day++
		fmt.Fprintf(os.Stderr, "day %d: %d events sent, %d failed, %.1fs\n", day, sent.Load(), failed.Load(), time.Since(t0).Seconds())
		if compact == "day" {
			return doCompact()
		}
		return nil
	})
	if err != nil {
		return err
	}
	if compact != "none" {
		if err := doCompact(); err != nil {
			return err
		}
	}
	fmt.Printf(`{"events":%d,"failed":%d,"seconds":%.2f}`+"\n", sent.Load(), failed.Load(), time.Since(t0).Seconds())
	if failed.Load() > 0 {
		return fmt.Errorf("%d requests failed", failed.Load())
	}
	return nil
}

func dumpEvents(rows int, out string) error {
	f, err := os.Create(out)
	if err != nil {
		return err
	}
	defer f.Close()
	enc := json.NewEncoder(f)
	return Walk(rows, func(batch []store.Event) error {
		for i := range batch {
			e := &batch[i]
			body, _ := json.Marshal(payloadOf(e))
			if err := enc.Encode(BulkItem{string(body), UA(e), IP(e), e.Strs[store.DimCountry], e.Strs[store.DimCity], e.TS}); err != nil {
				return err
			}
		}
		return nil
	})
}

// ---------------------------------------------------------------- oracle

type Query struct {
	ID string `json:"id"`
	store.Query
}

type OutRow struct {
	Key        string `json:"key"`
	Bucket     int64  `json:"bucket"`
	Pageviews  int64  `json:"pageviews"`
	Visitors   int64  `json:"visitors"`
	Sessions   int64  `json:"sessions"`
	Bounces    int64  `json:"bounces"`
	DurationUS int64  `json:"duration_us"`
	Events     int64  `json:"events"`
}

type Result struct {
	ID    string   `json:"id"`
	Rows  []OutRow `json:"rows"`
	Error string   `json:"error,omitempty"`
}

func readQueries(path string) ([]Query, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var qs []Query
	return qs, json.Unmarshal(b, &qs)
}

func runOracle(rows int, qf, out string, rollups bool) error {
	qs, err := readQueries(qf)
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "cforacle-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	s, err := store.Open(dir, store.Options{AutoCompactRows: 1 << 30})
	if err != nil {
		return err
	}
	if err := Walk(rows, func(batch []store.Event) error {
		b := make([]store.Event, len(batch))
		copy(b, batch)
		return s.Append(b)
	}); err != nil {
		return err
	}
	if err := s.Compact(); err != nil {
		return err
	}
	store.UseRollups = rollups
	res := make([]Result, len(qs))
	for i, q := range qs {
		res[i].ID = q.ID
		rs, err := s.Query(q.Query)
		if err != nil {
			res[i].Error = err.Error()
			continue
		}
		res[i].Rows = make([]OutRow, len(rs))
		for j, r := range rs {
			res[i].Rows[j] = OutRow{r.Key, r.Bucket, r.Pageviews, r.Visitors, r.Sessions, r.Bounces, r.DurationUS, r.Events}
		}
	}
	if err := s.Close(); err != nil {
		return err
	}
	return writeJSON(out, res)
}

// ---------------------------------------------------------------- random queries

var otherZones = []string{"UTC", "Asia/Kolkata", "America/Los_Angeles", "Australia/Lord_Howe", "Asia/Kathmandu", "Europe/London", "Pacific/Chatham"}

var groupDims = []string{"", "", "", "path", "ref_host", "ref_path", "country", "city", "os", "os_version", "browser", "browser_version", "device",
	"utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "event_name", "host", "entry_page", "exit_page", "time:day", "time:day", "time:week", "time:hour"}

var filterDims = []string{"path", "path", "ref_host", "country", "country", "city", "os", "browser", "device", "utm_source", "utm_medium", "event_name", "entry_page", "exit_page", "host", "os_version", "browser_version", "ref_path", "utm_campaign"}

func valuesOf(dim string, r *rand.Rand) string {
	pick := func(w *weighted, top int) string { return w.vals[r.IntN(min(top, len(w.vals)))] }
	switch dim {
	case "path", "entry_page", "exit_page":
		return pick(paths, 30)
	case "ref_host":
		if r.IntN(5) == 0 {
			return ""
		}
		return pick(refHosts, 10)
	case "ref_path":
		return pick(refPaths, 10)
	case "country":
		return countryList[r.IntN(15)]
	case "city":
		return pick(cities, 20)
	case "os":
		return pick(oses, 6)
	case "browser":
		return pick(browsers, 8)
	case "device":
		return pick(screens, 3)
	case "utm_source":
		if r.IntN(4) == 0 {
			return ""
		}
		return pick(utmSource, 12)
	case "utm_medium":
		return pick(utmMedium, 6)
	case "utm_campaign":
		return pick(utmCampaign, 10)
	case "event_name":
		if r.IntN(4) == 0 {
			return ""
		}
		return pick(eventNames, 5)
	case "host":
		return Sites[r.IntN(len(Sites))].Host
	case "os_version":
		return pick(osVers, 10)
	case "browser_version":
		return pick(brVers, 10)
	}
	return ""
}

func randomFilter(dim string, r *rand.Rand) store.Filter {
	f := store.Filter{Dim: dim}
	v := valuesOf(dim, r)
	switch x := r.IntN(10); {
	case x < 4:
		f.Op, f.Values = "eq", []string{v}
	case x < 5:
		f.Op, f.Values = "neq", []string{v}
	case x < 7:
		f.Op, f.Values = "in", []string{v, valuesOf(dim, r), valuesOf(dim, r)}
		if r.IntN(3) == 0 {
			f.Values = []string{v}
		}
	case x < 9:
		f.Op = "contains"
		if len(v) > 2 {
			i := r.IntN(len(v) - 1)
			v = v[i : i+1+r.IntN(min(4, len(v)-i))]
		}
		f.Values = []string{v}
	default:
		f.Op = "prefix"
		if len(v) > 1 {
			v = v[:1+r.IntN(len(v)-1)]
		}
		f.Values = []string{v}
	}
	return f
}

func localMidnight(day int, tz string) int64 {
	loc, err := time.LoadLocation(tz)
	die(err)
	t := Start.AddDate(0, 0, day)
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, loc).UnixMicro()
}

func randomQueries(n int, seed uint64) []Query {
	r := rand.New(rand.NewPCG(seed, 0xcf))
	var qs []Query
	// the dashboard, per site: what the default view and a typical filtered view ask
	for _, s := range Sites {
		from, to := localMidnight(Days-30, s.TZ), localMidnight(Days, s.TZ)
		for _, g := range []string{"", "time:day", "path", "ref_host", "country", "browser", "os", "device", "utm_source", "entry_page", "exit_page", "event_name"} {
			qs = append(qs, Query{Query: store.Query{Site: s.ID, From: from, To: to, TZ: s.TZ, GroupBy: g, Limit: 10}})
			qs = append(qs, Query{Query: store.Query{Site: s.ID, From: from, To: to, TZ: s.TZ, GroupBy: g, Limit: 10,
				Filters: []store.Filter{{Dim: "country", Op: "eq", Values: []string{FilterCountry()}}}}})
		}
	}
	for len(qs) < n {
		s := Sites[r.IntN(len(Sites))]
		q := store.Query{Site: s.ID, TZ: s.TZ}
		if x := r.IntN(100); x >= 70 && x < 85 {
			q.TZ = "UTC"
		} else if x >= 85 {
			q.TZ = otherZones[r.IntN(len(otherZones))]
		}
		switch x := r.IntN(100); {
		case x < 65:
			lens := []int{1, 1, 2, 7, 7, 14, 30, 30, 42}
			l := lens[r.IntN(len(lens))]
			d := r.IntN(Days - l + 1)
			q.From, q.To = localMidnight(d, q.TZ), localMidnight(d+l, q.TZ)
		case x < 90:
			q.From = Start.UnixMicro() + r.Int64N(int64(Days)*86400_000_000)
			q.To = q.From + 3600_000_000 + r.Int64N(int64(r.IntN(20)+1)*86400_000_000)
		default:
			q.From, q.To = Start.UnixMicro()-86400_000_000, Start.AddDate(0, 0, Days+1).UnixMicro()
		}
		q.GroupBy = groupDims[r.IntN(len(groupDims))]
		if q.GroupBy == "time:hour" && q.To-q.From > 3*86400_000_000 {
			q.GroupBy = "time:day"
		}
		nf := 0
		switch x := r.IntN(100); {
		case x < 40:
		case x < 75:
			nf = 1
		case x < 92:
			nf = 2
		default:
			nf = 3
		}
		for i := 0; i < nf; i++ {
			d := filterDims[r.IntN(len(filterDims))]
			if i == 0 && q.GroupBy != "" && !strings.HasPrefix(q.GroupBy, "time:") && r.IntN(3) == 0 {
				d = q.GroupBy // exercises the rollup path with filters on the grouped dimension
			}
			q.Filters = append(q.Filters, randomFilter(d, r))
		}
		q.OrderBy = []string{"", "", "visitors", "sessions", "events", "pageviews"}[r.IntN(6)]
		q.Limit = []int{0, 5, 10, 10, 50}[r.IntN(5)]
		qs = append(qs, Query{Query: q})
	}
	for i := range qs {
		qs[i].ID = fmt.Sprintf("q%03d", i)
	}
	return qs
}

// runWorker asks the Worker's query API one query at a time and records D1 meters per query.
func runWorker(url, qf, out string, rollups bool, token string) error {
	qs, err := readQueries(qf)
	if err != nil {
		return err
	}
	type meterT struct {
		RowsRead    int64   `json:"rows_read"`
		RowsWritten int64   `json:"rows_written"`
		CoreMS      float64 `json:"core_ms"`
	}
	var res []map[string]any
	var tot meterT
	t0 := time.Now()
	for _, q := range qs {
		body, _ := json.Marshal(map[string]any{"queries": []Query{q}, "use_rollups": rollups})
		req, _ := http.NewRequest("POST", url+"/api/query", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return err
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		var m meterT
		json.Unmarshal([]byte(resp.Header.Get("x-meter")), &m)
		tot.RowsRead += m.RowsRead
		tot.RowsWritten += m.RowsWritten
		tot.CoreMS += m.CoreMS
		var r struct {
			Results []struct {
				Rows  []OutRow       `json:"rows"`
				Stats map[string]any `json:"stats"`
			} `json:"results"`
			Error string `json:"error"`
		}
		if err := json.Unmarshal(b, &r); err != nil || resp.StatusCode != 200 {
			res = append(res, map[string]any{"id": q.ID, "error": fmt.Sprintf("%d %s", resp.StatusCode, b)})
			continue
		}
		res = append(res, map[string]any{"id": q.ID, "rows": r.Results[0].Rows, "stats": r.Results[0].Stats, "meter": m})
	}
	fmt.Fprintf(os.Stderr, `{"queries":%d,"rows_read":%d,"rows_written":%d,"core_ms":%.1f,"wall_s":%.1f}`+"\n", len(qs), tot.RowsRead, tot.RowsWritten, tot.CoreMS, time.Since(t0).Seconds())
	return writeJSON(out, res)
}

// ---------------------------------------------------------------- compare

func readResults(path string) (map[string]Result, []string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	var rs []Result
	if err := json.Unmarshal(b, &rs); err != nil {
		return nil, nil, err
	}
	m := map[string]Result{}
	var ids []string
	for _, r := range rs {
		m[r.ID] = r
		ids = append(ids, r.ID)
	}
	sort.Strings(ids)
	return m, ids, nil
}

func compare(a, b string) error {
	ra, ids, err := readResults(a)
	if err != nil {
		return err
	}
	rb, _, err := readResults(b)
	if err != nil {
		return err
	}
	diffs, rowsCmp := 0, 0
	for _, id := range ids {
		x, y := ra[id], rb[id]
		if _, ok := rb[id]; !ok {
			diffs++
			fmt.Printf("%s: missing in %s\n", id, b)
			continue
		}
		if x.Error != "" || y.Error != "" {
			if x.Error == "" || y.Error == "" {
				diffs++
				fmt.Printf("%s: error %q vs %q\n", id, x.Error, y.Error)
			}
			continue
		}
		rowsCmp += len(x.Rows)
		if len(x.Rows) != len(y.Rows) {
			diffs++
			fmt.Printf("%s: %d rows vs %d\n", id, len(x.Rows), len(y.Rows))
			continue
		}
		for i := range x.Rows {
			if x.Rows[i] != y.Rows[i] {
				diffs++
				fmt.Printf("%s row %d: %+v vs %+v\n", id, i, x.Rows[i], y.Rows[i])
				break
			}
		}
	}
	fmt.Printf(`{"queries":%d,"rows":%d,"diffs":%d}`+"\n", len(ids), rowsCmp, diffs)
	if diffs > 0 {
		return fmt.Errorf("%d queries differ", diffs)
	}
	return nil
}
