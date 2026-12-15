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

	"github.com/anujkaushik1/SpyDB/sheetfile"
	"github.com/anujkaushik1/SpyDB/tableexport"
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

// SameFile is where a table tab's edits are saved without asking: the file
// the table was last saved to, else the file its rows came from, when
// SpyDB writes that kind (CSV, Parquet, an Excel workbook of one sheet: one
// of several sheets would lose the others). "" means ask.
func (s *Service) SameFile(schema, table string) string {
	if linked := s.TableFile(schema, table); linked != "" {
		return linked
	}
	s.mu.Lock()
	origin := s.origins[tableKey(schema, table)]
	s.mu.Unlock()
	switch strings.ToLower(filepath.Ext(origin)) {
	case ".csv", ".parquet":
		return origin
	case ".xlsx":
		if x, err := sheetfile.Open(origin, ""); err == nil {
			n := len(x.Sheets())
			x.Close()
			if n == 1 {
				return origin
			}
		}
	}
	return ""
}

// SuggestedQueryFile is where saving a query result's rows starts: a file
// of its own beside the table's (clients-query.csv), never the table's own.
func (s *Service) SuggestedQueryFile(schema, table string) string {
	dir, name := s.suggestedFile(schema, table)
	ext := filepath.Ext(name)
	name = strings.TrimSuffix(name, ext) + "-query" + ext
	if dir == "" {
		dir = startDir()
	}
	if dir == "" {
		return name
	}
	return filepath.Join(dir, name)
}

// SaveQueryFile writes the rows of query (a plain SELECT) to path: CSV,
// Excel or Parquet. It runs again, read-only, so the file has the rows as
// they are now, edits and all. Written beside it first, then put in place.
func (s *Service) SaveQueryFile(query, path string) (SavedFile, error) {
	abs, format, err := checkSavePath(path)
	if err != nil {
		return SavedFile{}, err
	}
	if src := strings.TrimSpace(query); src == "" || !readOnlyQuery[firstWord(src)] {
		return SavedFile{}, errors.New("Only a query's rows (a SELECT) can be saved this way.")
	}
	db, _, err := s.connected()
	if err != nil {
		return SavedFile{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	tmp := tempBeside(abs)
	var rows int
	if format == "parquet" {
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM (\n"+query+"\n)").Scan(&rows); err != nil {
			return SavedFile{}, queryError(err)
		}
		if _, err := db.ExecContext(ctx, "COPY (\n"+query+"\n) TO "+quoteLiteral(tmp)+" (FORMAT parquet)"); err != nil {
			os.Remove(tmp)
			return SavedFile{}, queryError(err)
		}
	} else {
		columns, err := describe(ctx, db, query)
		if err != nil {
			return SavedFile{}, queryError(err)
		}
		names := make([]string, len(columns))
		categories := make([]string, len(columns))
		for i, c := range columns {
			names[i], categories[i] = c.Name, c.Category
		}
		w, err := tableexport.New(tmp, format, names, categories)
		if err != nil {
			return SavedFile{}, err
		}
		if _, _, err := queryText(ctx, db, query, w.Write); err != nil {
			os.Remove(tmp)
			return SavedFile{}, w.Abort(queryError(err))
		}
		if rows, err = w.Close(); err != nil {
			os.Remove(tmp)
			return SavedFile{}, err
		}
	}
	if err := os.Rename(tmp, abs); err != nil {
		os.Remove(tmp)
		return SavedFile{}, fmt.Errorf("Can't write %s: %v", filepath.Base(abs), unwrapPathError(err))
	}
	return SavedFile{Path: abs, Rows: rows}, nil
}

// Statements SaveQueryFile runs: queries only.
var readOnlyQuery = map[string]bool{"SELECT": true, "FROM": true, "WITH": true, "VALUES": true, "TABLE": true}

// checkSavePath: path's full form and kind (csv, xlsx, parquet), its folder there.
func checkSavePath(path string) (string, string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", "", errors.New("Type the file’s full path.")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", "", err
	}
	ext := strings.ToLower(filepath.Ext(abs))
	format, ok := saveFormats[ext]
	if !ok {
		if ext == ".duckdb" || ext == ".ddb" {
			return "", "", errors.New("A DuckDB database holds the whole workspace: use Save as DuckDB database.")
		}
		return "", "", fmt.Errorf("SpyDB saves rows as .xlsx, .csv or .parquet, not %s.", extOf(abs))
	}
	if st, err := os.Stat(filepath.Dir(abs)); err != nil || !st.IsDir() {
		return "", "", fmt.Errorf("There is no folder %s.", filepath.Dir(abs))
	}
	return abs, format, nil
}

// tempBeside: the file written first, in the same folder, then renamed over path.
func tempBeside(abs string) string {
	tmp := filepath.Join(filepath.Dir(abs), "."+filepath.Base(abs)+".spydb-saving"+filepath.Ext(abs))
	os.Remove(tmp)
	return tmp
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
	abs, format, err := checkSavePath(path)
	if err != nil {
		return SavedFile{}, err
	}
	db, _, err := s.connected()
	if err != nil {
		return SavedFile{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	tmp := tempBeside(abs)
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

// startDir is where a Save dialog starts without a file of the table's own: Downloads, Documents or home.
func startDir() string {
	if home, err := os.UserHomeDir(); err == nil {
		for _, d := range []string{"Downloads", "Documents", ""} {
			if st, err := os.Stat(filepath.Join(home, d)); err == nil && st.IsDir() {
				return filepath.Join(home, d)
			}
		}
	}
	return ""
}
