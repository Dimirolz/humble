// duckbench runs the same benchmark phases on DuckDB.
package main

import (
	"flag"
	"fmt"
	"os"
	"sort"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/benchq"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/gen"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/oracle"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

func die(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func main() {
	cmd := os.Args[1]
	fl := flag.NewFlagSet(cmd, flag.ExitOnError)
	rows := fl.Int("rows", 1_000_000, "pageviews")
	batch := fl.Int("batch", 1000, "events per commit")
	runs := fl.Int("runs", 30, "warm repetitions")
	out := fl.String("out", "/dev/stdout", "metrics file")
	n := fl.Int("n", 30, "batches")
	fl.Parse(os.Args[2:])
	path := fl.Arg(0)
	switch cmd {
	case "ingest":
		db, err := oracle.Open(path)
		die(err)
		t0 := time.Now()
		total := 0
		die(gen.Walk(*rows, func(evs []store.Event) error {
			for len(evs) > 0 {
				k := min(*batch, len(evs))
				if err := db.Append(evs[:k]); err != nil {
					return err
				}
				total += k
				evs = evs[k:]
			}
			return nil
		}))
		ack := time.Since(t0)
		t1 := time.Now()
		die(db.Materialize())
		mat := time.Since(t1)
		t2 := time.Now()
		_, err = db.SQL.Exec("CHECKPOINT")
		die(err)
		cp := time.Since(t2)
		die(db.Close())
		die(benchq.Emit(*out, map[string]any{"events": total, "ack_s": ack.Seconds(), "materialize_s": mat.Seconds(), "checkpoint_s": cp.Seconds(),
			"total_s": time.Since(t0).Seconds(), "peak_rss_mib": benchq.RSSMiB("VmHWM"), "rss_mib": benchq.RSSMiB("VmRSS")}))
	case "bench-open":
		t0 := time.Now()
		db, err := oracle.Open(path)
		die(err)
		openMS := ms(t0)
		rssOpen := benchq.RSSMiB("VmRSS")
		t1 := time.Now()
		_, err = db.Query(store.Query{Site: benchq.Site, From: gen.Start.UnixMicro(), To: gen.Start.AddDate(0, 0, gen.Days).UnixMicro()})
		die(err)
		first := ms(t1)
		die(db.Close())
		die(benchq.Emit(*out, map[string]any{"open_ms": openMS, "first_query_ms": first, "rss_open_mib": rssOpen, "rss_first_query_mib": benchq.RSSMiB("VmRSS")}))
	case "bench-queries":
		db, err := oracle.Open(path)
		die(err)
		res, err := benchq.RunAll(db, *runs)
		die(err)
		res["rss_warm_mib"] = benchq.RSSMiB("VmRSS")
		res["peak_rss_mib"] = benchq.RSSMiB("VmHWM")
		die(benchq.Emit(*out, res))
		die(db.Close())
	case "bench-flush":
		// humble's real flush: Appender for the events, plus its session UPDATE transaction, against a
		// sessions table with the same rows as the derived one. And the freshness cost: sessions derived
		// at query time (a view) instead of materialized.
		db, err := oracle.Open(path)
		die(err)
		_, err = db.SQL.Exec(`CREATE OR REPLACE TABLE sess AS SELECT site, usr, sno, ANY_VALUE(exit_page) AS exit_page, MAX(ts) AS last_ts, ANY_VALUE(s_pv) AS pv, ANY_VALUE(s_dur) AS dur FROM ev GROUP BY site, usr, sno`)
		die(err)
		var ids [][3]any
		rs, err := db.SQL.Query(`SELECT usr::VARCHAR, sno FROM sess USING SAMPLE reservoir(1%)`)
		die(err)
		for rs.Next() {
			var u string
			var s int64
			die(rs.Scan(&u, &s))
			ids = append(ids, [3]any{u, s, nil})
		}
		die(rs.Err())
		rs.Close()
		appendOnly := make([]float64, 0, *n)
		withUpdates := make([]float64, 0, *n)
		for i := 0; i < *n; i++ {
			b := benchq.MicroBatch(i, 1000)
			t0 := time.Now()
			die(db.Append(b))
			appendOnly = append(appendOnly, ms(t0))
			tx, err := db.SQL.Begin()
			die(err)
			st, err := tx.Prepare(`UPDATE sess SET exit_page = ?, last_ts = ?, pv = pv + 1 WHERE usr = ?::UUID AND sno = ?`)
			die(err)
			for k := 0; k < 600; k++ {
				id := ids[(i*600+k)%len(ids)]
				_, err := st.Exec("/x", int64(i), id[0], id[1])
				die(err)
			}
			st.Close()
			die(tx.Commit())
			withUpdates = append(withUpdates, ms(t0))
		}
		var cnt int64
		t2 := time.Now()
		die(db.SQL.QueryRow(`WITH a AS (SELECT site, usr, ts, ts - LAG(ts) OVER (PARTITION BY site, usr ORDER BY ts, lsn) AS gap FROM raw WHERE site = 'site-a') SELECT SUM(CASE WHEN gap IS NULL OR gap > 1800000000 THEN 1 ELSE 0 END) FROM a`).Scan(&cnt))
		onFly := ms(t2)
		die(db.Close())
		die(benchq.Emit(*out, map[string]any{"append_p50_ms": pct(appendOnly, .5), "append_p95_ms": pct(appendOnly, .95),
			"with_updates_p50_ms": pct(withUpdates, .5), "with_updates_p95_ms": pct(withUpdates, .95), "sessions_on_the_fly_ms": onFly, "sessions_on_the_fly_count": cnt}))
	case "bench-lifecycle":
		db, err := oracle.Open(path)
		die(err)
		t0 := time.Now()
		die(db.Tombstone("site-d", (store.DayOf(gen.Start.UnixMicro())+7)*86400_000_000))
		drop := ms(t0)
		t1 := time.Now()
		die(db.Tombstone("site-c", 1<<62))
		del := ms(t1)
		t2 := time.Now()
		die(db.Materialize())
		mat := ms(t2)
		t3 := time.Now()
		_, err = db.SQL.Exec("CHECKPOINT")
		die(err)
		cp := ms(t3)
		res := map[string]any{}
		for _, site := range []string{"site-c", "site-d"} {
			r, err := db.Query(store.Query{Site: site, From: gen.Start.UnixMicro(), To: gen.Start.AddDate(0, 0, gen.Days).UnixMicro(), GroupBy: "time:week", TZ: "UTC"})
			die(err)
			res["q:after/"+site] = r
		}
		die(db.Close())
		die(benchq.Emit(*out, map[string]any{"retention_ms": drop, "delete_site_ms": del, "rematerialize_ms": mat, "checkpoint_ms": cp, "results": res}))
	default:
		die(fmt.Errorf("unknown command %s", cmd))
	}
}

func ms(t time.Time) float64 { return float64(time.Since(t).Microseconds()) / 1000 }

func pct(xs []float64, p float64) float64 {
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	return s[min(int(float64(len(s))*p), len(s)-1)]
}
