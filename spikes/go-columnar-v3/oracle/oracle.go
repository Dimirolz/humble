// Package oracle loads the same events into DuckDB and answers the store's queries in SQL.
// It exists only for tests and benchmarks: the store module never imports it.
package oracle

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"os"
	"sort"
	"strings"

	duck "github.com/duckdb/duckdb-go/v2"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

// DB is one DuckDB database (":memory:" when path is empty).
type DB struct {
	SQL  *sql.DB
	conn driver.Conn
	con  *duck.Connector
	lsn  uint64
}

var dimDDL = func() string {
	var b strings.Builder
	for _, n := range store.DimNames {
		fmt.Fprintf(&b, ", %q VARCHAR NOT NULL", n)
	}
	return b.String()
}()

// Open creates the raw table if missing.
func Open(path string) (*DB, error) {
	con, err := duck.NewConnector(path, nil)
	if err != nil {
		return nil, err
	}
	db := sql.OpenDB(con)
	conn, err := con.Connect(context.Background())
	if err != nil {
		return nil, err
	}
	o := &DB{SQL: db, conn: conn, con: con}
	if lim := os.Getenv("DUCKDB_MEMORY_LIMIT"); lim != "" { // the spike's lean comparison
		if _, err := db.Exec(`SET memory_limit='` + lim + `'`); err != nil {
			return nil, err
		}
	}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS raw (lsn UBIGINT NOT NULL, site VARCHAR NOT NULL, ts BIGINT NOT NULL, etype UTINYINT NOT NULL,
		usr UUID NOT NULL, stable UUID NOT NULL` + dimDDL + `)`)
	if err != nil {
		return nil, err
	}
	if err := db.QueryRow(`SELECT COALESCE(MAX(lsn),0) FROM raw`).Scan(&o.lsn); err != nil {
		return nil, err
	}
	return o, nil
}

func (o *DB) Close() error {
	o.conn.Close()
	return o.SQL.Close()
}

// Append adds events via an Appender. LSNs here only need to keep arrival order.
func (o *DB) Append(evs []store.Event) error {
	a, err := duck.NewAppenderFromConn(o.conn, "", "raw")
	if err != nil {
		return err
	}
	row := make([]driver.Value, 6+store.NumDims)
	for i := range evs {
		e := &evs[i]
		o.lsn++
		row[0], row[1], row[2], row[3] = o.lsn, e.Site, e.TS, e.Type
		row[4], row[5] = duck.UUID(e.User), duck.UUID(e.Stable)
		for d := range e.Strs {
			row[6+d] = e.Strs[d]
		}
		if err := a.AppendRow(row...); err != nil {
			a.Close()
			return err
		}
	}
	return a.Close()
}

// Tombstone mirrors store.Tombstone semantics: only rows that already exist are removed.
func (o *DB) Tombstone(site string, before int64) error {
	q := fmt.Sprintf(`DELETE FROM raw WHERE ts < %d`, before)
	if site != "" {
		q += ` AND site = ` + lit(site)
	}
	_, err := o.SQL.Exec(q)
	return err
}

// Materialize derives sessions from raw with window functions, independently of the store's
// fragments and stitching: table ev is raw plus session attributes. Call after changing raw.
func (o *DB) Materialize() error {
	_, err := o.SQL.Exec(`CREATE OR REPLACE TABLE ev AS
	WITH a AS (
		SELECT *, ts - LAG(ts) OVER (PARTITION BY site, usr ORDER BY ts, lsn) AS gap FROM raw
	), b AS (
		SELECT * EXCLUDE (gap), SUM(CASE WHEN gap IS NULL OR gap > 1800000000 THEN 1 ELSE 0 END)
			OVER (PARTITION BY site, usr ORDER BY ts, lsn ROWS UNBOUNDED PRECEDING) AS sno FROM a
	), s AS (
		SELECT site, usr, sno,
			COUNT(*) FILTER (WHERE etype = 0) AS s_pv,
			MAX(ts) - MIN(ts) AS s_dur,
			COALESCE(arg_min(path, (ts, lsn)) FILTER (WHERE etype = 0), '') AS entry_page,
			COALESCE(arg_max(path, (ts, lsn)) FILTER (WHERE etype = 0), '') AS exit_page
		FROM b GROUP BY site, usr, sno
	)
	SELECT b.*, s.s_pv, s.s_dur, s.entry_page, s.exit_page FROM b JOIN s USING (site, usr, sno)`)
	return err
}

func lit(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func dimSQL(d string) string {
	if key, ok := strings.CutPrefix(d, "prop:"); ok {
		k := strings.ReplaceAll(key, `"`, `\"`)
		return fmt.Sprintf(`(CASE WHEN json_valid(props) THEN COALESCE(json_extract_string(props, %s), '') ELSE '' END)`, lit(`$."`+k+`"`))
	}
	return fmt.Sprintf("%q", d)
}

func filterSQL(f store.Filter) string {
	d := dimSQL(f.Dim)
	switch f.Op {
	case "eq":
		return d + " = " + lit(f.Values[0])
	case "neq":
		return d + " <> " + lit(f.Values[0])
	case "in":
		if len(f.Values) == 0 {
			return "FALSE"
		}
		vals := make([]string, len(f.Values))
		for i, v := range f.Values {
			vals[i] = lit(v)
		}
		return d + " IN (" + strings.Join(vals, ",") + ")"
	case "contains":
		return "contains(" + d + ", " + lit(f.Values[0]) + ")"
	case "prefix":
		return "starts_with(" + d + ", " + lit(f.Values[0]) + ")"
	}
	panic("bad op " + f.Op)
}

func whereSQL(site string, from, to int64, filters []store.Filter) string {
	c := []string{"site = " + lit(site), fmt.Sprintf("ts >= %d AND ts < %d", from, to)}
	for _, f := range filters {
		c = append(c, filterSQL(f))
	}
	return strings.Join(c, " AND ")
}

func localTS(tz string) string {
	if tz == "" {
		tz = "UTC"
	}
	return fmt.Sprintf("timezone(%s, make_timestamp(ts)::TIMESTAMP AT TIME ZONE 'UTC')", lit(tz))
}

func bucketSQL(unit, tz string) string {
	return fmt.Sprintf("epoch_us(date_trunc('%s', %s))", unit, localTS(tz))
}

func groupSQL(q store.Query) (expr string, isTime bool) {
	switch q.GroupBy {
	case "":
		return "''", false
	case "time:hour":
		return bucketSQL("hour", q.TZ), true
	case "time:day":
		return bucketSQL("day", q.TZ), true
	case "time:week":
		return bucketSQL("week", q.TZ), true
	}
	return dimSQL(q.GroupBy), false
}

// PageviewSQL and EventSQL are the two statements behind a Query.
func PageviewSQL(q store.Query) string {
	g, _ := groupSQL(q)
	return fmt.Sprintf(`WITH j AS (
		SELECT %s AS g, usr, sno, s_dur, s_pv FROM ev WHERE etype = 0 AND %s
	), p AS (
		SELECT g, usr, sno, COUNT(*) AS pv, ANY_VALUE(s_dur) AS dur, ANY_VALUE(s_pv) = 1 AS bnc FROM j GROUP BY g, usr, sno
	)
	SELECT g, SUM(pv)::BIGINT, COUNT(DISTINCT usr), COUNT(*), SUM(bnc::INT)::BIGINT, SUM(dur)::BIGINT FROM p GROUP BY g`, g, whereSQL(q.Site, q.From, q.To, q.Filters))
}

func EventSQL(q store.Query) string {
	g, _ := groupSQL(q)
	return fmt.Sprintf(`SELECT %s AS g, COUNT(*) FROM ev WHERE etype = 1 AND %s GROUP BY g`, g, whereSQL(q.Site, q.From, q.To, q.Filters))
}

// Query answers a store.Query in SQL.
func (o *DB) Query(q store.Query) ([]store.Row, error) {
	metrics := q.Metrics
	if metrics == 0 {
		metrics = store.MAll
	}
	_, isTime := groupSQL(q)
	type agg = store.Row
	groups := map[string]*agg{}
	get := func(g any) *agg {
		k := fmt.Sprint(g)
		a := groups[k]
		if a == nil {
			a = &agg{}
			if isTime {
				a.Bucket = g.(int64)
			} else {
				a.Key = g.(string)
			}
			groups[k] = a
		}
		return a
	}
	scanG := func() any {
		if isTime {
			return new(int64)
		}
		return new(string)
	}
	deref := func(p any) any {
		if isTime {
			return *p.(*int64)
		}
		return *p.(*string)
	}
	if metrics&(store.MPageviews|store.MVisitors|store.MSessions) != 0 {
		rows, err := o.SQL.Query(PageviewSQL(q))
		if err != nil {
			return nil, fmt.Errorf("%w\nSQL: %s", err, PageviewSQL(q))
		}
		for rows.Next() {
			g := scanG()
			var pv, vis, sess, bnc, dur int64
			if err := rows.Scan(g, &pv, &vis, &sess, &bnc, &dur); err != nil {
				rows.Close()
				return nil, err
			}
			a := get(deref(g))
			if metrics&store.MPageviews != 0 {
				a.Pageviews = pv
			}
			if metrics&store.MVisitors != 0 {
				a.Visitors = vis
			}
			if metrics&store.MSessions != 0 {
				a.Sessions, a.Bounces, a.DurationUS = sess, bnc, dur
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
	}
	if metrics&store.MEvents != 0 {
		rows, err := o.SQL.Query(EventSQL(q))
		if err != nil {
			return nil, fmt.Errorf("%w\nSQL: %s", err, EventSQL(q))
		}
		for rows.Next() {
			g := scanG()
			var n int64
			if err := rows.Scan(g, &n); err != nil {
				rows.Close()
				return nil, err
			}
			get(deref(g)).Events = n
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
	}
	out := make([]store.Row, 0, len(groups))
	for _, a := range groups {
		out = append(out, *a)
	}
	metric := func(r *store.Row) int64 {
		switch q.OrderBy {
		case "visitors":
			return r.Visitors
		case "sessions":
			return r.Sessions
		case "events":
			return r.Events
		}
		return r.Pageviews
	}
	sort.Slice(out, func(i, j int) bool {
		if isTime {
			return out[i].Bucket < out[j].Bucket
		}
		a, b := metric(&out[i]), metric(&out[j])
		if a != b {
			return a > b
		}
		return out[i].Key < out[j].Key
	})
	if q.GroupBy == "" && len(out) == 0 {
		out = []store.Row{{}}
	}
	if q.Limit > 0 && len(out) > q.Limit {
		out = out[:q.Limit]
	}
	return out, nil
}

// FunnelSQL builds chained step CTEs: each step takes, per session, the first eligible row after the
// previous step's row. rn orders a session's eligible rows by (ts, lsn).
func FunnelSQL(q store.FunnelQuery) string {
	var b strings.Builder
	fmt.Fprintf(&b, `WITH base AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY usr, sno ORDER BY ts, lsn) AS rn FROM ev WHERE %s)`,
		whereSQL(q.Site, q.From, q.To, q.Filters))
	step := func(s store.FunnelStep) string {
		c := []string{"TRUE"}
		switch s.Type {
		case "pageview":
			c = append(c, "etype = 0")
		case "custom":
			c = append(c, "etype = 1")
		}
		for _, f := range s.Filters {
			c = append(c, filterSQL(f))
		}
		return strings.Join(c, " AND ")
	}
	for i, s := range q.Steps {
		if i == 0 {
			fmt.Fprintf(&b, `, s0 AS (SELECT usr, sno, MIN(rn) AS rn FROM base WHERE %s GROUP BY usr, sno)`, step(s))
			continue
		}
		fmt.Fprintf(&b, `, s%d AS (SELECT e.usr, e.sno, MIN(e.rn) AS rn FROM base e JOIN s%d p ON e.usr = p.usr AND e.sno = p.sno AND e.rn > p.rn WHERE %s GROUP BY e.usr, e.sno)`, i, i-1, step(s))
	}
	b.WriteString(" SELECT ")
	for i := range q.Steps {
		if i > 0 {
			b.WriteString(", ")
		}
		fmt.Fprintf(&b, "(SELECT COUNT(*) FROM s%d)", i)
	}
	return b.String()
}

// Funnel answers a store.FunnelQuery in SQL.
func (o *DB) Funnel(q store.FunnelQuery) ([]int64, error) {
	out := make([]int64, len(q.Steps))
	ptrs := make([]any, len(q.Steps))
	for i := range out {
		ptrs[i] = &out[i]
	}
	s := FunnelSQL(q)
	if err := o.SQL.QueryRow(s).Scan(ptrs...); err != nil {
		return nil, fmt.Errorf("%w\nSQL: %s", err, s)
	}
	return out, nil
}

// RetentionSQL: weekly cohorts on the stable id.
func RetentionSQL(q store.RetentionQuery) string {
	return fmt.Sprintf(`WITH a AS (
		SELECT DISTINCT stable, %s AS w FROM ev WHERE etype = 0 AND stable <> '00000000-0000-0000-0000-000000000000'::UUID AND %s
	), c AS (SELECT stable, MIN(w) AS cohort FROM a GROUP BY stable)
	SELECT c.cohort, (a.w - c.cohort) / 604800000000, COUNT(*) FROM a JOIN c USING (stable) GROUP BY 1, 2 ORDER BY 1, 2`,
		bucketSQL("week", q.TZ), whereSQL(q.Site, q.From, q.To, q.Filters))
}

// Retention answers a store.RetentionQuery in SQL.
func (o *DB) Retention(q store.RetentionQuery) ([]store.RetentionCell, error) {
	s := RetentionSQL(q)
	rows, err := o.SQL.Query(s)
	if err != nil {
		return nil, fmt.Errorf("%w\nSQL: %s", err, s)
	}
	defer rows.Close()
	out := []store.RetentionCell{}
	for rows.Next() {
		var c store.RetentionCell
		var off float64
		if err := rows.Scan(&c.Cohort, &off, &c.Users); err != nil {
			return nil, err
		}
		c.Offset = int(off)
		out = append(out, c)
	}
	return out, rows.Err()
}

// Realtime answers store.Realtime in SQL.
func (o *DB) Realtime(site string, now int64) (int64, error) {
	rows, err := o.Query(store.Query{Site: site, From: now - 5*60_000_000, To: now + 1, Metrics: store.MVisitors})
	if err != nil {
		return 0, err
	}
	return rows[0].Visitors, nil
}
