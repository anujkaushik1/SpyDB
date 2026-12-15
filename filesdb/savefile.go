package filesdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Save to file: a table of a workspace in memory, written to a CSV, Excel
// or Parquet file on disk (its edits are in memory only until then). The
// file it was saved to is kept: the table's next saves go there too
// (TableFile). A DuckDB database is the whole workspace instead (SaveAs).

// SavedFile is where SaveTableFile wrote a table.
type SavedFile struct {
	Path string `json:"path"`
	Rows int    `json:"rows"`
}

// saveFormats: the file kinds a table saves to, by extension.
var saveFormats = map[string]string{".csv": "csv", ".xlsx": "xlsx", ".parquet": "parquet"}

func tableKey(schema, table string) string { return schema + "." + table }

// keepOrigin remembers the file a table's rows came from (an Excel sheet,
// an imported file): Save to file starts there.
func (s *Service) keepOrigin(schema, table, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.origins == nil {
		s.origins = map[string]string{}
	}
	s.origins[tableKey(schema, table)] = path
}

// TableFile is the file the table was last saved to in this workspace, or "".
func (s *Service) TableFile(schema, table string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.links[tableKey(schema, table)]
}

// originOf is the file a table or view reads or came from, or "".
func (s *Service) originOf(ctx context.Context, db *sql.DB, schema, table string) string {
	s.mu.Lock()
	origin := s.origins[tableKey(schema, table)]
	s.mu.Unlock()
	if origin != "" {
		return origin
	}
	var def sql.NullString
	if db.QueryRowContext(ctx, `SELECT sql FROM duckdb_views() WHERE database_name = current_database() AND schema_name = ? AND view_name = ?`, schema, table).Scan(&def) == nil {
		_, path := fileOfView(def.String)
		return path
	}
	return ""
}

// suggestedFile is where the Save dialog starts: the table's own file (its
// folder and name, as Excel, CSV or Parquet), else the table's name as an
// Excel file in Downloads or Documents.
func (s *Service) suggestedFile(schema, table string) (dir, name string) {
	ext := ".xlsx"
	if linked := s.TableFile(schema, table); linked != "" {
		return filepath.Dir(linked), filepath.Base(linked)
	}
	if db, _, err := s.connected(); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if origin := s.originOf(ctx, db, schema, table); origin != "" {
			base := filepath.Base(origin)
			for _, z := range []string{".gz", ".zst"} {
				base = strings.TrimSuffix(base, z)
			}
			oext := strings.ToLower(filepath.Ext(base))
			if _, ok := saveFormats[oext]; ok {
				ext = oext
			} else if oext == ".xlsm" {
				ext = ".xlsx"
			} else {
				ext = ".csv" // TSV, JSON, …: saved as CSV
			}
			return filepath.Dir(origin), strings.TrimSuffix(base, filepath.Ext(base)) + ext
		}
	}
	return "", table + ext
}

// SuggestedTableFile is where Save to file starts, as a full path when the
// table has a file of its own (the browser build's path box shows it).
func (s *Service) SuggestedTableFile(schema, table string) string {
	dir, name := s.suggestedFile(schema, table)
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, name)
}

// SaveTableFile writes every row of a table (or view) to path: CSV, Excel
// (.xlsx) or Parquet, by its extension. It writes a file beside it first,
// then puts it in place, so a file being replaced (the table's own, say)
// is never left half written. path becomes the table's file (TableFile).
func (s *Service) SaveTableFile(schema, table, path string) (SavedFile, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return SavedFile{}, errors.New("Type the file’s full path.")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return SavedFile{}, err
	}
	ext := strings.ToLower(filepath.Ext(abs))
	format, ok := saveFormats[ext]
	if !ok {
		if ext == ".duckdb" || ext == ".ddb" {
			return SavedFile{}, errors.New("A DuckDB database holds the whole workspace: use Save as DuckDB database.")
		}
		return SavedFile{}, fmt.Errorf("SpyDB saves a table as .xlsx, .csv or .parquet, not %s.", extOf(abs))
	}
	if st, err := os.Stat(filepath.Dir(abs)); err != nil || !st.IsDir() {
		return SavedFile{}, fmt.Errorf("There is no folder %s.", filepath.Dir(abs))
	}
	db, _, err := s.connected()
	if err != nil {
		return SavedFile{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	tmp := filepath.Join(filepath.Dir(abs), "."+filepath.Base(abs)+".spydb-saving"+ext)
	os.Remove(tmp)
	var rows int
	if format == "parquet" {
		var n int64
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+quoteTable(schema, table)).Scan(&n); err != nil {
			return SavedFile{}, queryError(err)
		}
		if _, err := db.ExecContext(ctx, "COPY "+quoteTable(schema, table)+" TO "+quoteLiteral(tmp)+" (FORMAT parquet)"); err != nil {
			os.Remove(tmp)
			return SavedFile{}, queryError(err)
		}
		rows = int(n)
	} else {
		rows, err = s.ExportTable(ctx, TableExport{Schema: schema, Table: table}, tmp, format)
		if err != nil {
			os.Remove(tmp)
			return SavedFile{}, err
		}
	}
	if err := os.Rename(tmp, abs); err != nil {
		os.Remove(tmp)
		return SavedFile{}, fmt.Errorf("Can't write %s: %v", filepath.Base(abs), unwrapPathError(err))
	}
	s.mu.Lock()
	if s.links == nil {
		s.links = map[string]string{}
	}
	s.links[tableKey(schema, table)] = abs
	delete(s.edited, tableKey(schema, table))
	s.mu.Unlock()
	return SavedFile{Path: abs, Rows: rows}, nil
}

// markEdited: a table's rows changed (the grid's saves, a statement that
// writes): they are in memory only until saved to a file.
func (s *Service) markEdited(schema, table string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.edited == nil {
		s.edited = map[string]bool{}
	}
	s.edited[tableKey(schema, table)] = true
}

// markAllEdited: a statement that may write ran in the query editor; any table may have changed.
func (s *Service) markAllEdited(ctx context.Context, db queryer) {
	rows, err := db.QueryContext(ctx, `SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = current_database() AND NOT temporary`)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var schema, table string
		if rows.Scan(&schema, &table) == nil {
			s.markEdited(schema, table)
		}
	}
}

// UnsavedTables: the tables of a workspace in memory whose rows are
// nowhere else, so they go when it closes: tables made in SQL, and tables
// copied from a file (or saved to one) and changed since. A table copied
// from a file and unchanged is still there in the file. 0 for a database file.
func (s *Service) UnsavedTables() int {
	cur := s.ActiveConnection()
	if cur == nil || cur.Path != "" {
		return 0
	}
	db, _, err := s.connected()
	if err != nil {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rows, err := db.QueryContext(ctx, `SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = current_database() AND NOT temporary`)
	if err != nil {
		return 0
	}
	defer rows.Close()
	n := 0
	s.mu.Lock()
	defer s.mu.Unlock()
	for rows.Next() {
		var schema, table string
		if rows.Scan(&schema, &table) != nil {
			continue
		}
		k := tableKey(schema, table)
		if s.edited[k] || (s.origins[k] == "" && s.links[k] == "") {
			n++
		}
	}
	return n
}
