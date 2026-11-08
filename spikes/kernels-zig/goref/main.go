// goref is the Go v3 reference for the kernel tournament: Go v3's store behind the same JSON-lines
// protocol as `rstore serve` (ops open, query, close), with rollups switchable per query.
package main

import (
	"bufio"
	"encoding/json"
	"os"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

type req struct {
	Op         string       `json:"op"`
	Dir        string       `json:"dir"`
	Q          *store.Query `json:"q"`
	UseRollups *bool        `json:"use_rollups"`
}

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<24)
	out := bufio.NewWriter(os.Stdout)
	enc := json.NewEncoder(out)
	var s *store.Store
	fail := func(err error) { enc.Encode(map[string]any{"ok": false, "error": err.Error()}) }
	for in.Scan() {
		var r req
		if err := json.Unmarshal(in.Bytes(), &r); err != nil {
			fail(err)
		} else {
			switch r.Op {
			case "open":
				if s != nil {
					s.Close()
				}
				var err error
				if s, err = store.Open(r.Dir, store.Options{}); err != nil {
					fail(err)
				} else {
					enc.Encode(map[string]any{"ok": true})
				}
			case "close":
				if s != nil {
					s.Close()
					s = nil
				}
				enc.Encode(map[string]any{"ok": true})
			case "query":
				store.UseRollups = r.UseRollups == nil || *r.UseRollups
				t0 := time.Now()
				rows, err := s.Query(*r.Q)
				us := time.Since(t0).Microseconds()
				store.UseRollups = true
				if err != nil {
					fail(err)
				} else {
					enc.Encode(map[string]any{"ok": true, "rows": rows, "us": us})
				}
			default:
				enc.Encode(map[string]any{"ok": false, "error": "unknown op " + r.Op})
			}
		}
		out.Flush()
	}
	if s != nil {
		s.Close()
	}
}
