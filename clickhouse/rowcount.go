package clickhouse

import (
	"context"
	"strconv"
	"time"
)

// TableName is a table as a query names it: database "" is the
// connection's database.
type TableName struct {
	Schema string `json:"schema"`
	Table  string `json:"table"`
}

// RowCount is how many rows a table has, for the check before a dangerous
// query ("This changes all 2,40,000 rows").
type RowCount struct {
	Schema string `json:"schema"`
	Table  string `json:"table"`
	Found  bool   `json:"found"`
	Rows   int64  `json:"rows"` // -1 when unknown (a view)
	Exact  bool   `json:"exact"`
	IsView bool   `json:"isView"`
}

// CountRows reads each table's rows: system.tables' total_rows (exact for
// the MergeTree family), else a count() stopped after a few seconds.
func (s *Service) CountRows(ctx context.Context, names []TableName) ([]RowCount, error) {
	c, err := s.connected()
	if err != nil {
		return nil, err
	}
	if len(names) > 20 {
		names = names[:20]
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out := make([]RowCount, 0, len(names))
	for _, n := range names {
		rc := RowCount{Schema: n.Schema, Table: n.Table, Rows: -1}
		rows, _, err := c.rows(ctx, request{sql: `SELECT database, name, engine, total_rows FROM system.tables
			WHERE database = if({db:String} = '', currentDatabase(), {db:String}) AND name = {t:String}`, params: map[string]string{"db": n.Schema, "t": n.Table}})
		if err != nil || len(rows) == 0 {
			out = append(out, rc)
			continue
		}
		rc.Found, rc.Schema = true, text(rows[0][0])
		engine := text(rows[0][2])
		if engine == "View" {
			rc.IsView = true
		} else if total := number(rows[0][3]); total != nil {
			rc.Rows, rc.Exact = *total, true
		} else if counted, _, err := c.rows(ctx, request{sql: "SELECT count() FROM " + quoteTable(rc.Schema, n.Table) + " SETTINGS max_execution_time = 3, timeout_overflow_mode = 'throw'"}); err == nil && len(counted) == 1 {
			if v, err := strconv.ParseInt(text(counted[0][0]), 10, 64); err == nil {
				rc.Rows, rc.Exact = v, true
			}
		}
		out = append(out, rc)
	}
	return out, nil
}
