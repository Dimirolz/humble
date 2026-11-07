// report merges phase JSONs from a results directory into Markdown tables and checks
// that each DuckDB label returned the same answers as the naive store.
package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/Dimirolz/humble/spikes/go-columnar/bench"
)

// labelled: <label>.<phase>.json
func load(dir string) (labels []string, data map[string]map[string]bench.Report) {
	data = map[string]map[string]bench.Report{}
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	sort.Strings(files)
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			panic(err)
		}
		var r bench.Report
		if err := json.Unmarshal(b, &r); err != nil {
			panic(fmt.Errorf("%s: %w", f, err))
		}
		parts := strings.Split(strings.TrimSuffix(filepath.Base(f), ".json"), ".")
		l := parts[0]
		if data[l] == nil {
			data[l] = map[string]bench.Report{}
			labels = append(labels, l)
		}
		data[l][parts[1]] = r
	}
	sort.SliceStable(labels, func(i, j int) bool { return labels[i] == "naive" && labels[j] != "naive" })
	return
}

// approxCols lists the result columns that depend on approx_count_distinct. Every
// other column must match the naive store within rounding.
var approxCols = map[string]map[int]bool{
	"unique_visitors":       {0: true},
	"visitors_per_day":      {0: true},
	"filtered_country_path": {1: true},
	"utm_campaigns_join":    {0: true, 3: true, 5: true}, // visitors, engagement (approx denominator), visitors %
}

func cell(v float64, f string) string {
	if v == 0 {
		return "-"
	}
	return fmt.Sprintf(f, v)
}

func main() {
	labels, d := load(os.Args[1])
	fmt.Printf("| engine | rows | ingest s | k rows/s | disk MiB | RSS after ingest MiB | peak RSS ingest MiB | open ms | first query ms | cold, all queries ms | RSS after open MiB | RSS warm MiB | Go heap warm MiB | 1s-flush append p50/p95 ms | 1s-flush with session updates p50/p95 ms |\n|%s\n", strings.Repeat("---|", 15))
	for _, l := range labels {
		in, q, m := d[l]["ingest"], d[l]["query"], d[l]["micro"]
		var open float64
		if q.MemOpen != nil {
			open = q.MemOpen.RSSMiB
		}
		kps := 0.0
		if in.IngestSec > 0 {
			kps = float64(in.Rows) / in.IngestSec / 1000
		}
		fmt.Printf("| %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s / %s | %s / %s |\n", l, cell(float64(in.Rows), "%.0f"),
			cell(in.IngestSec, "%.2f"), cell(kps, "%.0f"), cell(in.DiskMiB, "%.1f"), cell(in.Mem.RSSMiB, "%.0f"), cell(in.Mem.HWMMiB, "%.0f"),
			cell(q.OpenMs, "%.1f"), cell(q.FirstMs, "%.2f"), cell(q.ColdAllMs, "%.1f"), cell(open, "%.0f"), cell(q.Mem.RSSMiB, "%.0f"), cell(q.Mem.GoHeapMiB, "%.0f"),
			cell(m.AppendP50, "%.1f"), cell(m.AppendP95, "%.1f"), cell(m.MicroP50, "%.1f"), cell(m.MicroP95, "%.1f"))
	}
	var order []string
	seen := map[string]bool{}
	type key struct{ l, q string }
	stats := map[key]bench.QStat{}
	for _, l := range labels {
		for _, q := range d[l]["query"].Queries {
			k := q.Name + "/" + q.Range
			if !seen[k] {
				seen[k] = true
				order = append(order, k)
			}
			stats[key{l, k}] = q
		}
	}
	active := labels[:0:0]
	for _, l := range labels {
		if len(d[l]["query"].Queries) > 0 {
			active = append(active, l)
		}
	}
	fmt.Printf("\nWarm latency, p50 / p95 in ms.\n\n| query | %s |\n|---|%s\n", strings.Join(active, " | "), strings.Repeat("---|", len(active)))
	sums := map[string]map[string]float64{}
	for _, k := range order {
		fmt.Printf("| %s |", k)
		rg := k[strings.Index(k, "/")+1:]
		for _, l := range active {
			s := stats[key{l, k}]
			if s.Runs == 0 {
				fmt.Print(" - |")
				continue
			}
			fmt.Printf(" %.2f / %.2f |", s.P50Us/1000, s.P95Us/1000)
			if sums[l] == nil {
				sums[l] = map[string]float64{}
			}
			sums[l][rg] += s.P50Us / 1000
		}
		fmt.Println()
	}
	for _, rg := range []string{"7d", "30d"} {
		fmt.Printf("| **sum of p50s, %s** |", rg)
		for _, l := range active {
			fmt.Printf(" **%.1f** |", sums[l][rg])
		}
		fmt.Println()
	}
	fmt.Println("\nCross-engine result check against naive (`exact` = same keys and values within rounding; approximations are DuckDB's approx_count_distinct).")
	base := d["naive"]["query"].Results
	for _, l := range active {
		if l == "naive" {
			continue
		}
		res := d[l]["query"].Results
		bad, approxMax := 0, 0.0
		perQuery := map[string]float64{}
		var issues []string
		for k, want := range base {
			got := res[k]
			approx := approxCols[k[:strings.Index(k, "/")]]
			if len(got) != len(want) {
				bad++
				issues = append(issues, fmt.Sprintf("%s: %d rows vs %d", k, len(got), len(want)))
				continue
			}
			for i := range want {
				if got[i].Key != want[i].Key || len(got[i].Vals) != len(want[i].Vals) {
					bad++
					issues = append(issues, fmt.Sprintf("%s row %d: %q %v vs %q %v", k, i, got[i].Key, got[i].Vals, want[i].Key, want[i].Vals))
					break
				}
				for j := range want[i].Vals {
					a, b := got[i].Vals[j], want[i].Vals[j]
					rel := math.Abs(a-b) / math.Max(math.Abs(b), 1e-9)
					if approx[j] {
						approxMax = math.Max(approxMax, rel)
						perQuery[k] = math.Max(perQuery[k], rel)
					} else if math.Abs(a-b) > 0.011 && rel > 1e-5 {
						bad++
						issues = append(issues, fmt.Sprintf("%s row %d col %d: %v vs %v", k, i, j, a, b))
					}
				}
			}
		}
		sort.Strings(issues)
		fmt.Printf("- %s: %d differing values in non-approximate columns across %d result sets; max deviation in approximate columns %.1f%%\n", l, bad, len(base), approxMax*100)
		for _, s := range issues {
			fmt.Println("  -", s)
		}
		var names []string
		for k := range perQuery {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			fmt.Printf("  - %s: %.1f%%\n", k, perQuery[k]*100)
		}
	}
}
