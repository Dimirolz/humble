package utils

import (
	"database/sql"
	"fmt"
	"runtime"
	"time"
)

// @TODO: remove after tests
func bToMb(b uint64) uint64 {
	return b / 1024 / 1024
}

func PrintMemUsage() {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	memData := map[string]any{
		"alloc":       bToMb(mem.Alloc),
		"total_alloc": bToMb(mem.TotalAlloc),
		"sys":         bToMb(mem.Sys),
		"num_gc":      mem.NumGC,
	}
	fmt.Println(memData)
}

func Avg[T int | float32](slice map[time.Time]T) float32 {
	if len(slice) == 0 {
		return 0
	}
	total := Sum(slice)
	return float32(total) / float32(len(slice))
}

func Sum[T int | float32](slice map[time.Time]T) T {
	if len(slice) == 0 {
		return 0
	}
	var total T
	for _, count := range slice {
		total += count
	}
	return total
}

func ScanRows[T int | float32](rows *sql.Rows) (map[time.Time]T, error) {
	results := make(map[time.Time]T)
	for rows.Next() {
		var result T
		var date time.Time
		if err := rows.Scan(&result, &date); err != nil {
			return nil, err
		}
		results[date] = result
	}
	return results, nil
}
