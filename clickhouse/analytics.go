package clickhouse

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// A table's analytics (the Analytics view of a table tab,
// TableAnalytics.tsx): from ClickHouse's own log of the queries it ran
// (system.query_log, kept for days) over the last hours asked for, how many
// queries read and wrote the table, how much they read and wrote, which took
// the most time; and from system.parts and system.columns, its size now.
// Only system tables are read.

// TableAnalytics is one table's numbers over a window of time.
type TableAnalytics struct {
	At     int64  `json:"at"` // the server's clock, Unix milliseconds
	Schema string `json:"schema"`
	Name   string `json:"name"`
	Engine string `json:"engine"`
	Hours  int    `json:"hours"` // the window: the last this many hours

	// Size now (active parts).
	Rows             *int64       `json:"rows"`
	Bytes            *int64       `json:"bytes"`        // compressed, on disk
	Uncompressed     *int64       `json:"uncompressed"` // the data before compression
	Parts            int64        `json:"parts"`
	Partitions       int64        `json:"partitions"`
	LastModified     string       `json:"lastModified"` // the newest part, RFC 3339
	PendingMutations int64        `json:"pendingMutations"`
	Columns          []ColumnSize `json:"columns"` // the largest first, at most 12

	// In the window.
	Kinds      []KindTotal      `json:"kinds"`      // per query kind (Select, Insert…)
	Timeline   []TimelinePoint  `json:"timeline"`   // queries per stretch of the window
	BucketS    int              `json:"bucketS"`    // each point's stretch, seconds
	Statements []TableStatement `json:"statements"` // the queries that used the table, grouped as ClickHouse normalizes them, the most time first
	LogNote    string           `json:"logNote"`    // why there is nothing from the log (no access, logging off), "" if it was read
}

// ColumnSize is one column's size on disk.
type ColumnSize struct {
	Name         string `json:"name"`
	Type         string `json:"type"`
	Bytes        int64  `json:"bytes"`
	Uncompressed int64  `json:"uncompressed"`
}

// KindTotal is one kind of query against the table in the window.
type KindTotal struct {
	Kind         string  `json:"kind"`  // ClickHouse's query_kind: Select, Insert, Alter…
	Group        string  `json:"group"` // read, write or other
	Queries      int64   `json:"queries"`
	Failed       int64   `json:"failed"`
	RowsRead     int64   `json:"rowsRead"`
	BytesRead    int64   `json:"bytesRead"`
	RowsWritten  int64   `json:"rowsWritten"`
	BytesWritten int64   `json:"bytesWritten"`
	TotalMs      float64 `json:"totalMs"`
}

// TimelinePoint is the queries that started in one stretch of the window.
type TimelinePoint struct {
	At     int64 `json:"at"` // the stretch's start, Unix milliseconds
	Reads  int64 `json:"reads"`
	Writes int64 `json:"writes"`
	Failed int64 `json:"failed"`
}

// TableStatement is one normalized query that used the table.
type TableStatement struct {
	ID          string  `json:"id"` // normalized_query_hash
	Query       string  `json:"query"`
	User        string  `json:"user"`
	Kind        string  `json:"kind"` // read, write or other
	Calls       int64   `json:"calls"`
	Failed      int64   `json:"failed"`
	TotalMs     float64 `json:"totalMs"`
	MeanMs      float64 `json:"meanMs"`
	MaxMs       float64 `json:"maxMs"`
	RowsRead    int64   `json:"rowsRead"`
	RowsWritten int64   `json:"rowsWritten"`
	MaxMemory   int64   `json:"maxMemory"` // the most memory one run took, bytes
	Last        string  `json:"last"`      // its latest run, RFC 3339
}

const maxTableStatements = 500

// The log's rows for the table in the window: finished queries and failed
// ones (not the start rows), sent by a client (not the parts of a
// distributed query).
const queryLogWhere = `
FROM system.query_log
WHERE event_date >= toDate(now() - toIntervalHour({h:UInt32})) AND event_time >= now() - toIntervalHour({h:UInt32})
  AND type != 'QueryStart' AND is_initial_query AND has(tables, {full:String})`

// What counts as a write: inserts, and the changes ALTER makes (UPDATE and DELETE are ALTERs, or lightweight).
const writeKinds = `('Insert', 'Alter', 'Delete', 'Update')`

// TableAnalytics reads one table's numbers over the last hours (1 to 720).
func (s *Service) TableAnalytics(ctx context.Context, schema, table string, hours int) (TableAnalytics, error) {
	c, err := s.connected()
	if err != nil {
		return TableAnalytics{}, err
	}
	if hours < 1 || hours > 720 {
		hours = 24
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out := TableAnalytics{Schema: schema, Name: table, Hours: hours, Columns: []ColumnSize{}, Kinds: []KindTotal{}, Timeline: []TimelinePoint{}, Statements: []TableStatement{}}
	p := map[string]string{"db": schema, "t": table, "h": strconv.Itoa(hours), "full": schema + "." + table}

	rows, _, err := c.rows(ctx, request{sql: `SELECT engine, toUnixTimestamp64Milli(now64()) FROM system.tables WHERE database = {db:String} AND name = {t:String}`, params: p})
	if err != nil {
		return TableAnalytics{}, toQueryError(err)
	}
	if len(rows) == 0 {
		return TableAnalytics{}, fmt.Errorf("Table %s.%s was not found. Refresh the sidebar.", schema, table)
	}
	out.Engine = text(rows[0][0])
	out.At = num(rows[0][1])

	// Size: a view or a Memory table has no parts (its numbers stay nil).
	if rows, _, err = c.rows(ctx, request{sql: `SELECT count(), sum(rows), sum(data_compressed_bytes), sum(data_uncompressed_bytes), uniqExact(partition), toUnixTimestamp(max(modification_time))
		FROM system.parts WHERE database = {db:String} AND table = {t:String} AND active`, params: p}); err != nil {
		return TableAnalytics{}, toQueryError(err)
	}
	if len(rows) == 1 {
		out.Parts = num(rows[0][0])
		if out.Parts > 0 {
			out.Rows, out.Bytes, out.Uncompressed = number(rows[0][1]), number(rows[0][2]), number(rows[0][3])
			out.Partitions = num(rows[0][4])
			out.LastModified = unixText(num(rows[0][5]))
		}
	}
	if rows, _, err = c.rows(ctx, request{sql: `SELECT name, type, data_compressed_bytes, data_uncompressed_bytes FROM system.columns
		WHERE database = {db:String} AND table = {t:String} AND data_compressed_bytes > 0 ORDER BY data_compressed_bytes DESC LIMIT 12`, params: p}); err == nil {
		for _, r := range rows {
			out.Columns = append(out.Columns, ColumnSize{Name: text(r[0]), Type: text(r[1]), Bytes: num(r[2]), Uncompressed: num(r[3])})
		}
	}
	if rows, _, err = c.rows(ctx, request{sql: `SELECT count() FROM system.mutations WHERE database = {db:String} AND table = {t:String} AND NOT is_done`, params: p}); err == nil && len(rows) == 1 {
		out.PendingMutations = num(rows[0][0])
	}

	// The query log: it may be off (log_queries = 0) or not readable by this user. Its absence loses only its part.
	if err := readQueryLog(ctx, c, p, hours, &out); err != nil {
		out.LogNote = logNote(err)
		out.Kinds, out.Timeline, out.Statements = []KindTotal{}, []TimelinePoint{}, []TableStatement{}
	}
	return out, nil
}

func readQueryLog(ctx context.Context, c *client, p map[string]string, hours int, out *TableAnalytics) error {
	rows, _, err := c.rows(ctx, request{sql: `SELECT toString(query_kind), count(), countIf(type != 'QueryFinish'), sum(read_rows), sum(read_bytes), sum(written_rows), sum(written_bytes), sum(query_duration_ms)` +
		queryLogWhere + ` GROUP BY query_kind ORDER BY count() DESC`, params: p})
	if err != nil {
		return err
	}
	for _, r := range rows {
		k := KindTotal{Kind: text(r[0]), Queries: num(r[1]), Failed: num(r[2]), RowsRead: num(r[3]), BytesRead: num(r[4]), RowsWritten: num(r[5]), BytesWritten: num(r[6]), TotalMs: float(r[7])}
		k.Group = kindGroup(k.Kind)
		out.Kinds = append(out.Kinds, k)
	}

	// About 48 points over the window, each a whole number of minutes.
	out.BucketS = max(60, hours*3600/48/60*60)
	tp := map[string]string{"b": strconv.Itoa(out.BucketS)}
	for k, v := range p {
		tp[k] = v
	}
	if rows, _, err = c.rows(ctx, request{sql: `SELECT toUnixTimestamp(toStartOfInterval(event_time, toIntervalSecond({b:UInt32}))) * 1000 AS at,
		countIf(query_kind = 'Select'), countIf(query_kind IN ` + writeKinds + `), countIf(type != 'QueryFinish')` + queryLogWhere + ` GROUP BY at ORDER BY at`, params: tp}); err != nil {
		return err
	}
	for _, r := range rows {
		out.Timeline = append(out.Timeline, TimelinePoint{At: num(r[0]), Reads: num(r[1]), Writes: num(r[2]), Failed: num(r[3])})
	}

	if rows, _, err = c.rows(ctx, request{sql: fmt.Sprintf(`SELECT toString(normalized_query_hash), left(argMax(query, event_time), 8000), argMax(user, event_time), toString(any(query_kind)),
		count(), countIf(type != 'QueryFinish'), sum(query_duration_ms), avg(query_duration_ms), max(query_duration_ms),
		sum(read_rows), sum(written_rows), max(memory_usage), toUnixTimestamp(max(event_time))`+queryLogWhere+`
		GROUP BY normalized_query_hash ORDER BY sum(query_duration_ms) DESC, count() DESC LIMIT %d`, maxTableStatements), params: p}); err != nil {
		return err
	}
	for _, r := range rows {
		out.Statements = append(out.Statements, TableStatement{
			ID: text(r[0]), Query: text(r[1]), User: text(r[2]), Kind: kindGroup(text(r[3])),
			Calls: num(r[4]), Failed: num(r[5]), TotalMs: float(r[6]), MeanMs: float(r[7]), MaxMs: float(r[8]),
			RowsRead: num(r[9]), RowsWritten: num(r[10]), MaxMemory: num(r[11]), Last: unixText(num(r[12])),
		})
	}
	return nil
}

// kindGroup: a query kind as read, write or other.
func kindGroup(kind string) string {
	switch kind {
	case "Select":
		return "read"
	case "Insert", "Alter", "Delete", "Update":
		return "write"
	}
	return "other"
}

func logNote(err error) string {
	msg := toQueryError(err).Message
	switch {
	case strings.Contains(msg, "UNKNOWN_TABLE") || strings.Contains(msg, "query_log") && (strings.Contains(msg, "doesn't exist") || strings.Contains(msg, "Unknown table")):
		return "ClickHouse keeps no query log here (system.query_log is missing: query_log is off in the server's settings), so there are no query numbers."
	case strings.Contains(msg, "ACCESS_DENIED") || strings.Contains(msg, "Not enough privileges"):
		return "This user can’t read system.query_log, so there are no query numbers. A grant of SELECT on system.query_log gives them."
	}
	return "Couldn’t read system.query_log: " + msg
}

func num(v *string) int64 {
	if n := number(v); n != nil {
		return *n
	}
	return 0
}

func float(v *string) float64 {
	if v == nil {
		return 0
	}
	f, _ := strconv.ParseFloat(*v, 64)
	return f
}

// unixText: Unix seconds as RFC 3339 (UTC); "" for none.
func unixText(sec int64) string {
	if sec <= 0 {
		return ""
	}
	return time.Unix(sec, 0).UTC().Format(time.RFC3339)
}
