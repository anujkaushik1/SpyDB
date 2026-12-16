package filesdb

import (
	"context"
	"database/sql"
	"time"
)

// TableName is a table as a query names it: schema "" is the current one.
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
	Rows   int64  `json:"rows"` // -1 when unknown (a view over a file that can't be read)
	Exact  bool   `json:"exact"`
	IsView bool   `json:"isView"`
}

// CountRows counts each table's rows on the editor's own connection (so a
// temporary table or a USE counts as the query would see it). DuckDB counts
// fast; a view over a big file stops after a few seconds. DuckDB matches
// names in any case, quoted or not, so the lookup does too.
func (s *Service) CountRows(ctx context.Context, names []TableName) ([]RowCount, error) {
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	editor := s.editor
	s.mu.Unlock()
	if editor == nil {
		return nil, &QueryError{Message: "No workspace is open. Open a file first."}
	}
	if len(names) > 20 {
		names = names[:20]
	}
	out := make([]RowCount, 0, len(names))
	for _, n := range names {
		rc := RowCount{Schema: n.Schema, Table: n.Table, Rows: -1}
		var kind sql.NullString
		err := editor.QueryRowContext(ctx, `SELECT table_type FROM information_schema.tables
			WHERE lower(table_name) = lower(?) AND (lower(table_schema) = lower(?) OR (? = '' AND table_schema = current_schema())) LIMIT 1`, n.Table, n.Schema, n.Schema).Scan(&kind)
		if err != nil {
			out = append(out, rc)
			continue
		}
		rc.Found = true
		rc.IsView = kind.String == "VIEW"
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		var count int64
		if err := editor.QueryRowContext(cctx, "SELECT count(*) FROM "+quoteTable(n.Schema, n.Table)).Scan(&count); err == nil {
			rc.Rows, rc.Exact = count, true
		}
		cancel()
		out = append(out, rc)
	}
	return out, nil
}
