package harness

import (
	"encoding/json"
	"strconv"
)

func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }
func itoa(x int64) string                 { return strconv.FormatInt(x, 10) }
