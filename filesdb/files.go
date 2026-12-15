package filesdb

import (
	"context"
	"database/sql"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/sheetfile"
)

// A data file's kind, by its name: how DuckDB reads it.
const (
	kindCSV     = "csv"
	kindParquet = "parquet"
	kindJSON    = "json"
	kindExcel   = "excel"
	kindDuckDB  = "duckdb"
)

// FileKind is the kind of file at path ("csv", "parquet", "json", "excel",
// "duckdb"), or "" when SpyDB doesn't open that kind. Compressed CSV and
// JSON (.gz, .zst) are read as they are.
func FileKind(path string) string {
	name := strings.ToLower(filepath.Base(path))
	for _, z := range []string{".gz", ".zst"} {
		name = strings.TrimSuffix(name, z)
	}
	switch filepath.Ext(name) {
	case ".csv", ".tsv", ".tab", ".txt", ".psv":
		return kindCSV
	case ".parquet", ".pq":
		return kindParquet
	case ".json", ".jsonl", ".ndjson":
		return kindJSON
	case ".xlsx", ".xlsm":
		if name != strings.ToLower(filepath.Base(path)) {
			return "" // a compressed Excel file isn't one
		}
		return kindExcel
	case ".duckdb", ".ddb":
		return kindDuckDB
	case ".db":
		if isDuckDBFile(path) {
			return kindDuckDB
		}
	}
	return ""
}

// Extensions are the file names SpyDB opens, for the Open dialog and the
// system's "Open with" (without the dot).
var Extensions = []string{"csv", "tsv", "tab", "txt", "psv", "gz", "zst", "parquet", "pq", "json", "jsonl", "ndjson", "xlsx", "xlsm", "duckdb", "ddb", "db"}

// TableRef names a table or view of the workspace, as the sidebar lists it.
type TableRef struct {
	Schema        string `json:"schema"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`          // table, or file (a view reading a file)
	QualifiedName string `json:"qualifiedName"` // as ListTables writes it
}

func tableRef(schema, name, kind string) TableRef {
	return TableRef{Schema: schema, Name: name, Kind: kind, QualifiedName: qualifiedName(schema, name)}
}

// Opened is what OpenFile did: the workspace it is in (opened for it when
// none was), and the tables or views it made (none for a DuckDB database:
// its own tables are in the sidebar).
type Opened struct {
	Info   ConnectionInfo `json:"info"`
	Tables []TableRef     `json:"tables"`
	Notes  []string       `json:"notes"` // e.g. "read as Latin-1: it isn't UTF-8"
	// Problems: why files AddFiles was given didn't open (the others did).
	Problems []string `json:"problems"`
}

// OpenFile opens one file: a DuckDB database becomes the workspace; a data
// file is added to the open workspace (a new one in memory when none is)
// as a view reading the file, or tables for an Excel workbook's sheets.
func (s *Service) OpenFile(path string) (Opened, error) {
	// The database open already: nothing to do. Checked before the file is
	// read: Windows refuses a read of a file DuckDB holds.
	if cur := s.ActiveConnection(); cur != nil && cur.Path != "" {
		if abs, err := filepath.Abs(strings.TrimSpace(path)); err == nil && samePath(cur.Path, abs) {
			return Opened{Info: *cur, Tables: []TableRef{}, Notes: []string{}, Problems: []string{}}, nil
		}
	}
	abs, err := checkFile(path)
	if err != nil {
		return Opened{}, err
	}
	kind := FileKind(abs)
	switch kind {
	case "":
		return Opened{}, fmt.Errorf("SpyDB doesn't open %s files. It opens CSV, TSV, Excel (.xlsx), Parquet and JSON files, and DuckDB databases.", extOf(abs))
	case kindDuckDB:
		if n := s.UnsavedTables(); n > 0 {
			return Opened{}, fmt.Errorf("%s would replace this workspace, and its %s in memory would be lost. Save it as a DuckDB database, or close it, then open %s again.",
				filepath.Base(abs), plural(n, "table"), filepath.Base(abs))
		}
		info, err := s.OpenDatabase(abs, false)
		return Opened{Info: info, Tables: []TableRef{}, Notes: []string{}, Problems: []string{}}, err
	}
	if s.ActiveConnection() == nil {
		if _, err := s.OpenMemory(); err != nil {
			return Opened{}, err
		}
	}
	tables, notes, err := s.addFile(abs, kind)
	if err != nil {
		return Opened{}, err
	}
	s.remember(abs, kind)
	s.openedFile(abs)
	info := s.ActiveConnection()
	if info == nil {
		return Opened{}, errors.New("The workspace closed meanwhile.")
	}
	return Opened{Info: *info, Tables: tables, Notes: notes, Problems: []string{}}, nil
}

// checkFile is path made absolute, once it is a readable file.
func checkFile(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", errors.New("Choose a file.")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("%s isn't there (moved or deleted?).", abs)
		}
		return "", fmt.Errorf("Can't read %s: %v", abs, unwrapPathError(err))
	}
	if st.IsDir() {
		return "", fmt.Errorf("%s is a folder: choose a file in it.", filepath.Base(abs))
	}
	f, err := os.Open(abs)
	if err != nil {
		ext := strings.ToLower(filepath.Ext(abs))
		if ext == ".duckdb" || ext == ".ddb" {
			return abs, nil // locked by DuckDB elsewhere (Windows refuses the read): DuckDB says so when it opens it
		}
		return "", fmt.Errorf("Can't read %s: %v", filepath.Base(abs), unwrapPathError(err))
	}
	f.Close()
	return abs, nil
}

func extOf(path string) string {
	if e := filepath.Ext(path); e != "" {
		return e
	}
	return "these"
}

// addFile makes the view (or, for Excel, the tables) for one file in the
// workspace's main schema.
func (s *Service) addFile(path, kind string) ([]TableRef, []string, error) {
	db, _, err := s.connected()
	if err != nil {
		return nil, nil, err
	}
	if info := s.ActiveConnection(); info != nil && info.ReadOnly {
		return nil, nil, errors.New("This database is read-only here, so no file can be added to it. Open the file in a new workspace in memory.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	if kind == kindExcel {
		tables, notes, renamed, err := addExcel(ctx, db, path)
		s.keepRenames(renamed)
		for _, t := range tables {
			s.keepOrigin(t.Schema, t.Name, path)
		}
		return tables, notes, err
	}
	reader, notes, err := readerFor(ctx, db, path, kind)
	if err != nil {
		return nil, nil, err
	}
	name, err := freeName(ctx, db, baseName(path))
	if err != nil {
		return nil, nil, err
	}
	cols, renamed, err := friendlyColumns(ctx, db, reader)
	if err != nil {
		return nil, nil, queryError(err)
	}
	// A file up to copyLimit is copied in as a table, to edit (Save to file
	// writes it back); a bigger one is a view reading the file, read-only.
	copyIn := fileSize(path) <= copyLimit(path)
	what, kind := "VIEW", "file"
	if copyIn {
		what, kind = "TABLE", "table"
	}
	if _, err := db.ExecContext(ctx, "CREATE "+what+" "+quoteIdent(name)+" AS SELECT "+cols+" FROM "+reader); err != nil {
		return nil, nil, queryError(err)
	}
	if copyIn {
		s.keepOrigin("main", name, path)
	} else if os.Getenv("SPYDB_FILES_COPY_LIMIT") == "" { // (the tests' views need no note)
		notes = append(notes, fmt.Sprintf("%s is big (%s): it is read from disk as it is, read-only. Right-click it in the sidebar → Import as table, to edit its rows.", filepath.Base(path), sizeLabel(fileSize(path))))
	}
	if len(renamed) > 0 {
		s.keepRenames(renamed)
		notes = append(notes, renamedNote(filepath.Base(path), renamed))
	}
	return []TableRef{tableRef("main", name, kind)}, notes, nil
}

// copyLimit is the biggest data file copied in as a table on open (to
// edit): 256 MB, a compressed one 32 MB (it holds several times that).
// SPYDB_FILES_COPY_LIMIT (bytes) sets it instead (the tests: a small one).
func copyLimit(path string) int64 {
	if v, err := strconv.ParseInt(os.Getenv("SPYDB_FILES_COPY_LIMIT"), 10, 64); err == nil {
		return v
	}
	ext := strings.ToLower(filepath.Ext(path))
	if ext == ".gz" || ext == ".zst" {
		return 32 << 20
	}
	return 256 << 20
}

func fileSize(path string) int64 {
	if st, err := os.Stat(path); err == nil {
		return st.Size()
	}
	return 0
}

// sizeLabel: 300 MB, 1.2 GB.
func sizeLabel(n int64) string {
	if n >= 1<<30 {
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	}
	return fmt.Sprintf("%d MB", n>>20)
}

// readerFor is the table function that reads path (read_csv('…'), …),
// tried once so a file DuckDB can't read is refused here, with its reason.
// A CSV that isn't UTF-8 is read as Latin-1 (Windows-1252's text, in
// practice), and says so.
func readerFor(ctx context.Context, db *sql.DB, path, kind string) (string, []string, error) {
	lit := quoteLiteral(path)
	var reader string
	switch kind {
	case kindCSV:
		reader = "read_csv(" + lit + ")"
	case kindParquet:
		reader = "read_parquet(" + lit + ")"
	case kindJSON:
		reader = "read_json_auto(" + lit + ")"
	}
	notes := []string{}
	_, err := db.ExecContext(ctx, "SELECT * FROM "+reader+" LIMIT 0")
	if err != nil && kind == kindCSV && strings.Contains(strings.ToLower(err.Error()), "unicode") {
		latin := "read_csv(" + lit + ", encoding = 'latin-1')"
		_, err2 := db.ExecContext(ctx, "SELECT * FROM "+latin+" LIMIT 0")
		if err2 != nil && strings.Contains(err2.Error(), "sniffing") {
			latin = "read_csv(" + lit + ", encoding = 'latin-1', strict_mode = false)"
			_, err2 = db.ExecContext(ctx, "SELECT * FROM "+latin+" LIMIT 0")
		}
		if err2 == nil {
			reader, err = latin, nil
			notes = append(notes, filepath.Base(path)+" isn't UTF-8: it is read as Latin-1 (Windows) text.")
		}
	}
	// A CSV DuckDB's strict reader can't make out (line ends of both kinds, a
	// file saved in parts on Windows and elsewhere): read leniently.
	if err != nil && kind == kindCSV && strings.Contains(err.Error(), "sniffing") {
		lenient := "read_csv(" + lit + ", strict_mode = false)"
		if _, err2 := db.ExecContext(ctx, "SELECT * FROM "+lenient+" LIMIT 0"); err2 == nil {
			reader, err = lenient, nil
		}
	}
	if err != nil {
		return "", nil, fmt.Errorf("DuckDB can't read %s: %s", filepath.Base(path), firstLine(cleanMessage(err.Error())))
	}
	return reader, notes, nil
}

// addExcel makes a table of each sheet that has rows: the sheet goes
// through a CSV file of its own (cells as sheetfile reads them: raw
// numbers, ISO dates), which DuckDB's CSV reader types, header and all.
func addExcel(ctx context.Context, db *sql.DB, path string) ([]TableRef, []string, [][2]string, error) {
	var allRenamed [][2]string
	first, err := sheetfile.Open(path, "")
	if err != nil {
		return nil, nil, nil, err
	}
	sheets := first.Sheets()
	first.Close()
	tables := []TableRef{}
	notes := []string{}
	base := baseName(path)
	for _, sheet := range sheets {
		x, err := sheetfile.Open(path, sheet)
		if err != nil {
			return tables, notes, allRenamed, err
		}
		if x.Rows() == 0 {
			x.Close()
			notes = append(notes, fmt.Sprintf("Sheet %q is empty: left out.", sheet))
			continue
		}
		tmp, err := sheetToCSV(x)
		x.Close()
		if err != nil {
			return tables, notes, allRenamed, err
		}
		want := base
		if len(sheets) > 1 {
			want = base + "_" + sheet
		}
		name, err := freeName(ctx, db, cleanName(want))
		reader := "read_csv(" + quoteLiteral(tmp) + ", all_varchar = false, null_padding = true)"
		var cols string
		var renamed [][2]string
		if err == nil {
			cols, renamed, err = friendlyColumns(ctx, db, reader)
		}
		if err == nil {
			_, err = db.ExecContext(ctx, "CREATE TABLE "+quoteIdent(name)+" AS SELECT "+cols+" FROM "+reader)
		}
		os.Remove(tmp)
		if err != nil {
			return tables, notes, allRenamed, fmt.Errorf("Sheet %q: %s", sheet, queryError(err).Error())
		}
		if len(renamed) > 0 {
			allRenamed = append(allRenamed, renamed...)
			label := filepath.Base(path)
			if len(sheets) > 1 {
				label += ", sheet " + sheet
			}
			notes = append(notes, renamedNote(label, renamed))
		}
		tables = append(tables, tableRef("main", name, "table"))
	}
	if len(tables) == 0 {
		return nil, nil, allRenamed, fmt.Errorf("%s has no rows in any sheet.", filepath.Base(path))
	}
	return tables, notes, allRenamed, nil
}

// sheetToCSV writes a sheet to a temporary CSV file, every row as wide as
// the widest (Excel leaves trailing empty cells out).
func sheetToCSV(x *sheetfile.XLSX) (string, error) {
	var rows [][]string
	width := 0
	for {
		row, err := x.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		rows = append(rows, row)
		width = max(width, len(row))
	}
	f, err := os.CreateTemp("", "spydb-sheet-*.csv")
	if err != nil {
		return "", err
	}
	w := csv.NewWriter(f)
	for _, row := range rows {
		for len(row) < width {
			row = append(row, "")
		}
		if err := w.Write(row); err != nil {
			f.Close()
			os.Remove(f.Name())
			return "", err
		}
	}
	w.Flush()
	if err := w.Error(); err != nil {
		f.Close()
		os.Remove(f.Name())
		return "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// AddFiles opens several files in turn (the Open dialog's picks): one that
// fails doesn't stop the others; its reason is in the notes.
func (s *Service) AddFiles(paths []string) (Opened, error) {
	out := Opened{Tables: []TableRef{}, Notes: []string{}, Problems: []string{}}
	var lastErr error
	for _, p := range paths {
		o, err := s.OpenFile(p)
		if err != nil {
			lastErr = err
			log.Printf("SpyDB: couldn't open %s: %v", p, err) // in the app's log too, for a file the system passed
			msg := err.Error()
			if name := filepath.Base(p); !strings.Contains(msg, name) {
				msg = name + ": " + msg
			}
			out.Problems = append(out.Problems, msg)
			continue
		}
		out.Info = o.Info
		out.Tables = append(out.Tables, o.Tables...)
		out.Notes = append(out.Notes, o.Notes...)
	}
	if out.Info.Conn == 0 {
		if lastErr == nil {
			lastErr = errors.New("Choose a file.")
		}
		return Opened{}, lastErr
	}
	return out, nil
}

// ImportAsTable turns a view on a file into a table of the same name with
// the file's rows, to edit them (the file itself never changes). It is one
// transaction: the view stays if anything fails.
func (s *Service) ImportAsTable(schema, view string) (TableRef, error) {
	db, _, err := s.connected()
	if err != nil {
		return TableRef{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	var isView bool
	if err := db.QueryRowContext(ctx, "SELECT count(*) > 0 FROM duckdb_views() WHERE database_name = current_database() AND schema_name = ? AND view_name = ? AND NOT internal", schema, view).Scan(&isView); err != nil {
		return TableRef{}, queryError(err)
	}
	if !isView {
		return TableRef{}, fmt.Errorf("%s isn't a view (any more): it may be a table already. Refresh the sidebar.", view)
	}
	origin := s.originOf(ctx, db, schema, view)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return TableRef{}, queryError(err)
	}
	defer tx.Rollback()
	tmp := "spydb_import_" + fmt.Sprint(time.Now().UnixNano())
	for _, st := range []string{
		"CREATE TABLE " + quoteTable(schema, tmp) + " AS SELECT * FROM " + quoteTable(schema, view),
		"DROP VIEW " + quoteTable(schema, view),
		"ALTER TABLE " + quoteTable(schema, tmp) + " RENAME TO " + quoteIdent(view),
	} {
		if _, err := tx.ExecContext(ctx, st); err != nil {
			return TableRef{}, queryError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return TableRef{}, queryError(err)
	}
	if origin != "" {
		s.keepOrigin(schema, view, origin)
	}
	return tableRef(schema, view, "table"), nil
}

// baseName is a table name from a file name: "Sales 2024.csv.gz" → sales_2024.
func baseName(path string) string {
	name := filepath.Base(path)
	for {
		ext := filepath.Ext(name)
		if ext == "" || len(ext) > 8 {
			break
		}
		name = strings.TrimSuffix(name, ext)
	}
	return cleanName(name)
}

var notWord = regexp.MustCompile(`[^a-z0-9_]+`)

// cleanName is a plain SQL name: lower case letters, digits and _, not
// starting with a digit.
func cleanName(s string) string {
	n := strings.Trim(notWord.ReplaceAllString(strings.ToLower(s), "_"), "_")
	if n == "" {
		return "file"
	}
	if n[0] >= '0' && n[0] <= '9' {
		n = "t_" + n
	}
	return n
}

// freeName is want, or want_2, want_3…: a name no table or view of the main
// schema has.
func freeName(ctx context.Context, db *sql.DB, want string) (string, error) {
	rows, err := db.QueryContext(ctx, `SELECT lower(table_name) FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = 'main'
		UNION ALL SELECT lower(view_name) FROM duckdb_views() WHERE database_name = current_database() AND schema_name = 'main' AND NOT internal`)
	if err != nil {
		return "", queryError(err)
	}
	defer rows.Close()
	taken := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			return "", queryError(err)
		}
		taken[n] = true
	}
	if !taken[want] {
		return want, nil
	}
	for i := 2; ; i++ {
		n := fmt.Sprintf("%s_%d", want, i)
		if !taken[n] {
			return n, nil
		}
	}
}

// AddPending keeps files the system asked SpyDB to open (Open with SpyDB,
// a file given on the command line) until the window takes them.
func (s *Service) AddPending(paths ...string) {
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	for _, p := range paths {
		if abs, err := filepath.Abs(p); err == nil && FileKind(abs) != "" {
			s.pending = append(s.pending, abs)
			s.gotFiles = true
		}
	}
}

// PendingFiles hands the window the files waiting to open, once.
func (s *Service) PendingFiles() []string {
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	out := s.pending
	s.pending = nil
	if len(out) > 0 {
		log.Printf("SpyDB: %d file(s) to open: %v", len(out), out)
	}
	if out == nil {
		out = []string{}
	}
	return out
}
