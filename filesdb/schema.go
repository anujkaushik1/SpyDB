package filesdb

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

// SchemaInfo is one schema of the workspace and the tables and views in it.
type SchemaInfo struct {
	Name   string      `json:"name"`
	Tables []TableInfo `json:"tables"`
}

// TableInfo is a table or view shown in the sidebar.
type TableInfo struct {
	Schema        string `json:"schema"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`          // table, view, or file (a view OpenFile made, reading a file)
	Engine        string `json:"engine"`        // for a view on a file: "CSV file", "Parquet file", "JSON file"
	File          string `json:"file"`          // that file's path
	QualifiedName string `json:"qualifiedName"` // schema.name, quoted only where SQL needs it (main left out)
	EstimatedRows *int64 `json:"estimatedRows"` // DuckDB's estimate for a table; nil for a view
}

// catalog is a context for the catalog's own quick queries.
func catalog() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 15*time.Second)
}

const tablesQuery = `
SELECT s.schema_name, t.name, t.kind, t.size, t.sql
FROM duckdb_schemas() s
LEFT JOIN (
  SELECT schema_name, table_name AS name, 'table' AS kind, estimated_size AS size, NULL AS sql FROM duckdb_tables() WHERE database_name = current_database() AND NOT internal
  UNION ALL
  SELECT schema_name, view_name, 'view', NULL, sql FROM duckdb_views() WHERE database_name = current_database() AND NOT internal
) t ON t.schema_name = s.schema_name
WHERE s.database_name = current_database() AND NOT s.internal OR s.database_name = current_database() AND s.schema_name = 'main'
ORDER BY s.schema_name <> 'main', s.schema_name, t.kind = 'table', t.name`

// ListTables lists the workspace's schemas (main first) with their tables
// and views; views on a file are named for what they read (Engine, File).
func (s *Service) ListTables() ([]SchemaInfo, error) {
	db, _, err := s.connected()
	if err != nil {
		return nil, err
	}
	ctx, cancel := catalog()
	defer cancel()
	rows, err := db.QueryContext(ctx, tablesQuery)
	if err != nil {
		return nil, queryError(err)
	}
	defer rows.Close()
	schemas := []SchemaInfo{}
	for rows.Next() {
		var schema string
		var name, kind, def sql.NullString
		var size sql.NullInt64
		if err := rows.Scan(&schema, &name, &kind, &size, &def); err != nil {
			return nil, queryError(err)
		}
		if len(schemas) == 0 || schemas[len(schemas)-1].Name != schema {
			schemas = append(schemas, SchemaInfo{Name: schema, Tables: []TableInfo{}})
		}
		if !name.Valid {
			continue // an empty schema
		}
		t := TableInfo{Schema: schema, Name: name.String, Kind: kind.String, QualifiedName: qualifiedName(schema, name.String)}
		if size.Valid {
			n := size.Int64
			t.EstimatedRows = &n
		}
		if kind.String == "view" {
			if t.Engine, t.File = fileOfView(def.String); t.Engine != "" {
				t.Kind = "file"
			}
		}
		g := &schemas[len(schemas)-1]
		g.Tables = append(g.Tables, t)
	}
	if err := rows.Err(); err != nil {
		return nil, queryError(err)
	}
	return schemas, nil
}

// fileOfView reads what file a view made by OpenFile reads: its kind's
// label and the path, from the view's SQL (… FROM read_csv('path'…)).
// fileLabel names a file by its kind: read_csv reads TSV too, read_json_auto JSON Lines.
func fileLabel(label, path string) string {
	ext := strings.ToLower(filepath.Ext(strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(path), ".gz"), ".zst")))
	switch {
	case label == "CSV file" && (ext == ".tsv" || ext == ".tab"):
		return "TSV file"
	case label == "CSV file" && ext == ".psv":
		return "PSV file"
	case label == "JSON file" && (ext == ".jsonl" || ext == ".ndjson"):
		return "JSON Lines file"
	}
	return label
}

func fileOfView(def string) (label, path string) {
	for fn, l := range map[string]string{"read_csv(": "CSV file", "read_parquet(": "Parquet file", "read_json_auto(": "JSON file"} {
		at := strings.Index(def, fn)
		if at < 0 {
			continue
		}
		rest := def[at+len(fn):]
		if !strings.HasPrefix(rest, "'") {
			return l, ""
		}
		var b strings.Builder
		for i := 1; i < len(rest); i++ {
			if rest[i] == '\'' {
				if i+1 < len(rest) && rest[i+1] == '\'' {
					b.WriteByte('\'')
					i++
					continue
				}
				return fileLabel(l, b.String()), b.String()
			}
			b.WriteByte(rest[i])
		}
		return l, ""
	}
	return "", ""
}

// TableColumns lists one table's or view's columns, for the SQL editor's
// autocomplete.
type TableColumns struct {
	Schema  string   `json:"schema"`
	Table   string   `json:"table"`
	Columns []string `json:"columns"`
}

// ListColumns returns every table's and view's columns, in one query.
func (s *Service) ListColumns() ([]TableColumns, error) {
	db, _, err := s.connected()
	if err != nil {
		return nil, err
	}
	ctx, cancel := catalog()
	defer cancel()
	rows, err := db.QueryContext(ctx, `SELECT schema_name, table_name, column_name FROM duckdb_columns()
		WHERE database_name = current_database() AND NOT internal ORDER BY schema_name, table_name, column_index`)
	if err != nil {
		return nil, queryError(err)
	}
	defer rows.Close()
	out := []TableColumns{}
	for rows.Next() {
		var schema, table, col string
		if err := rows.Scan(&schema, &table, &col); err != nil {
			return nil, queryError(err)
		}
		if len(out) == 0 || out[len(out)-1].Schema != schema || out[len(out)-1].Table != table {
			out = append(out, TableColumns{Schema: schema, Table: table, Columns: []string{}})
		}
		out[len(out)-1].Columns = append(out[len(out)-1].Columns, col)
	}
	return out, rows.Err()
}

// ListDatabases is the workspace's database (DuckDB's catalogs attached in
// the editor aren't listed: the sidebar shows the workspace).
func (s *Service) ListDatabases() ([]string, error) {
	info := s.ActiveConnection()
	if info == nil {
		return []string{}, nil
	}
	return []string{info.Database}, nil
}

// TableColumn describes a column for the grid header.
type TableColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"`       // as DuckDB writes it: INTEGER, VARCHAR, DECIMAL(10,2), INTEGER[]
	Category   string `json:"category"`   // number, bool, time, json, text or other (for colouring)
	PrimaryKey bool   `json:"primaryKey"` // in the table's primary key (shown; rows are found by rowid)
	Editable   bool   `json:"editable"`   // can be changed: a table's column, not a generated one
	Generated  bool   `json:"generated"`  // GENERATED ALWAYS AS: DuckDB computes it
	HasDefault bool   `json:"hasDefault"` // a DEFAULT fills it when a new row leaves it out
}

// column is a column with what edits need.
type column struct {
	TableColumn
	nullable bool
}

// relation is a table or view of the workspace.
type relation struct {
	kind     string // table or view
	readOnly string // why its rows can't be changed, or ""
	oid      int64  // DuckDB's id for it: dropped and made again, it's another table
}

// findRelation is schema.name as DuckDB knows it, or nil.
func findRelation(ctx context.Context, db queryer, schema, name string, readOnlyDB bool) (*relation, error) {
	var kind string
	var oid int64
	var def sql.NullString
	err := db.QueryRowContext(ctx, `SELECT kind, oid, sql FROM (
		SELECT 'table' AS kind, table_oid AS oid, NULL AS sql FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = ? AND table_name = ?
		UNION ALL SELECT 'view', view_oid, sql FROM duckdb_views() WHERE database_name = current_database() AND schema_name = ? AND view_name = ? AND NOT internal) LIMIT 1`,
		schema, name, schema, name).Scan(&kind, &oid, &def)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r := &relation{kind: kind, oid: oid}
	switch {
	case kind == "view":
		if label, _ := fileOfView(def.String); label != "" {
			r.readOnly = "a " + label + ", read as it is on disk. Right-click it in the sidebar → Import as table, to edit its rows"
		} else {
			r.readOnly = "a view"
		}
	case readOnlyDB:
		r.readOnly = "the database file is read-only"
	}
	return r, nil
}

// queryer is *sql.DB, *sql.Conn or *sql.Tx.
type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// tableColumns reads a table's or view's columns.
func tableColumns(ctx context.Context, db queryer, schema, table string) ([]column, error) {
	rows, err := db.QueryContext(ctx, `SELECT column_name, data_type, is_nullable, column_default IS NOT NULL, is_generated
		FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = ? AND table_name = ? ORDER BY column_index`, schema, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns := []column{}
	for rows.Next() {
		var col column
		var generated sql.NullBool
		if err := rows.Scan(&col.Name, &col.Type, &col.nullable, &col.HasDefault, &generated); err != nil {
			return nil, err
		}
		col.Category = categoryOf(col.Type)
		col.Generated = generated.Bool
		if col.Generated {
			col.HasDefault = false
		}
		columns = append(columns, col)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(columns) == 0 {
		return nil, fmt.Errorf("%s.%s was not found. Refresh the sidebar.", schema, table)
	}
	// The primary key's columns, shown with a key.
	keyRows, err := db.QueryContext(ctx, `SELECT unnest(constraint_column_names) FROM duckdb_constraints()
		WHERE database_name = current_database() AND schema_name = ? AND table_name = ? AND constraint_type = 'PRIMARY KEY'`, schema, table)
	if err == nil {
		defer keyRows.Close()
		for keyRows.Next() {
			var name string
			if keyRows.Scan(&name) == nil {
				for i := range columns {
					if columns[i].Name == name {
						columns[i].PrimaryKey = true
					}
				}
			}
		}
	}
	return columns, nil
}

// categoryOf groups a DuckDB type for colouring in the grid: number, bool,
// time, json, text or other.
func categoryOf(typ string) string {
	t := strings.ToUpper(strings.TrimSpace(typ))
	if strings.HasSuffix(t, "]") {
		return "json" // a LIST or ARRAY
	}
	head := t
	if at := strings.IndexAny(t, "( "); at >= 0 {
		head = t[:at]
	}
	switch head {
	case "BOOLEAN", "BOOL", "LOGICAL":
		return "bool"
	case "TINYINT", "SMALLINT", "INTEGER", "INT", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT",
		"FLOAT", "REAL", "DOUBLE", "DECIMAL", "NUMERIC", "INT1", "INT2", "INT4", "INT8", "FLOAT4", "FLOAT8", "VARINT", "BIGNUM":
		return "number"
	case "DATE", "TIME", "TIMESTAMP", "TIMESTAMPTZ", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS", "DATETIME", "INTERVAL", "TIMETZ":
		return "time"
	case "JSON", "STRUCT", "MAP", "UNION":
		return "json"
	case "VARCHAR", "TEXT", "STRING", "CHAR", "BPCHAR", "UUID", "ENUM", "BLOB", "BYTEA", "BIT":
		return "text"
	}
	if strings.HasPrefix(t, "TIMESTAMP WITH TIME ZONE") || strings.HasPrefix(t, "TIME WITH TIME ZONE") {
		return "time"
	}
	return "other"
}
