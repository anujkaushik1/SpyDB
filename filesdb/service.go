// Package filesdb is SpyDB's file workspace: CSV, TSV, Excel, Parquet and
// JSON files, and DuckDB databases, opened in DuckDB (embedded, nothing to
// install). A workspace is one DuckDB database, in memory or in a .duckdb
// file; each data file opened becomes a view that reads the file as it is
// on disk (Excel sheets become tables: DuckDB has no Excel reader built in).
// "Import as table" copies a file's rows into a table, to edit them. The
// screens call it through Service, as they call the SQL engines: table
// pages, the query editor, edits, exports.
package filesdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/anujkaushik1/SpyDB/reopen"
	"github.com/duckdb/duckdb-go/v2"
)

// ConnectionInfo describes the open workspace. Host, Port, User and
// Database have the names the SQL sidebar's footer reads (as Postgres's).
type ConnectionInfo struct {
	Host          string `json:"host"`          // always ""
	Port          int    `json:"port"`          // always 0
	User          string `json:"user"`          // always ""
	Database      string `json:"database"`      // the workspace's name: "In memory" or the file's name
	ServerVersion string `json:"serverVersion"` // DuckDB's version, e.g. v2.0.1
	Path          string `json:"path"`          // the .duckdb file; "" for a workspace in memory
	ReadOnly      bool   `json:"readOnly"`      // the database file can't be written
	Conn          uint64 `json:"conn"`          // counts workspaces opened: rows read in one save only in it
}

// Service holds the open workspace between Open… and Close.
type Service struct {
	// queryMu lets one query run at a time in the editor's connection.
	// Always lock queryMu before mu.
	queryMu sync.Mutex

	// mu guards the fields below: Wails runs each call on its own goroutine.
	mu          sync.Mutex
	db          *sql.DB
	editor      *sql.Conn // the query editor's own connection: SET, temporary tables and USE carry over
	info        *ConnectionInfo
	generation  uint64
	cancelQuery context.CancelFunc
	runs        map[string]*storedRun // latest RunQuery rows per query tab, for FetchRows
	runSeq      int
	renames     map[string]string // headers renamed in this workspace (lower case) → their names, for quoteHint
	origins     map[string]string // schema.table → the file its rows came from (savefile.go)
	links       map[string]string // schema.table → the file it was saved to (savefile.go)
	edited      map[string]bool   // schema.table → changed since it was copied from or saved to a file (UnsavedTables)
	opened      []string          // the data files opened in this workspace in memory, to open again at the next start (reopen.go)

	fileMu sync.Mutex // guards files-recent.json (recent.go)

	pendingMu sync.Mutex
	pending   []string // files to open that came from the system (Open with SpyDB), not yet taken
	gotFiles  bool     // the system has asked SpyDB to open files: Reopen leaves the workspace to them
}

const memoryName = "In memory"

// OpenMemory opens a new, empty workspace in memory (closing any other).
// Its tables go when it closes, unless saved (SaveAs).
func (s *Service) OpenMemory() (ConnectionInfo, error) {
	info, err := s.open("")
	if err == nil {
		s.keepOpen()
	}
	return info, err
}

// OpenDatabase opens a DuckDB database file as the workspace; create makes
// it when it isn't there (an existing file is opened, never replaced).
func (s *Service) OpenDatabase(path string, create bool) (ConnectionInfo, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return ConnectionInfo{}, errors.New("Choose a DuckDB database file.")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return ConnectionInfo{}, err
	}
	if _, err := os.Stat(abs); err != nil {
		if !os.IsNotExist(err) || !create {
			return ConnectionInfo{}, fmt.Errorf("Can't open %s: %v", abs, unwrapPathError(err))
		}
	} else if ok, err := duckDBHeader(abs); err == nil && !ok { // unreadable (locked): DuckDB's open says why
		return ConnectionInfo{}, fmt.Errorf("%s isn't a DuckDB database.", filepath.Base(abs))
	}
	info, err := s.open(abs)
	if err == nil {
		s.remember(abs, "duckdb")
		s.keepOpen()
	}
	return info, err
}

// open replaces the workspace with a new DuckDB database at path ("" in memory).
func (s *Service) open(path string) (ConnectionInfo, error) {
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	if s.cancelQuery != nil {
		s.cancelQuery()
	}
	s.closeLocked()
	s.mu.Unlock()

	readOnly := false
	db, err := openDB(path, false)
	if err != nil && path != "" && isPermissionError(err) {
		// A file this user may read but not write (or a folder that is): read-only.
		if db, err = openDB(path, true); err == nil {
			readOnly = true
		}
	}
	if err != nil {
		return ConnectionInfo{}, fileError(path, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	editor, err := db.Conn(ctx)
	if err != nil {
		db.Close()
		return ConnectionInfo{}, fileError(path, err)
	}
	var version string
	if err := editor.QueryRowContext(ctx, "SELECT version()").Scan(&version); err != nil {
		editor.Close()
		db.Close()
		return ConnectionInfo{}, fileError(path, err)
	}
	name := memoryName
	if path != "" {
		name = filepath.Base(path)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.generation++
	s.db, s.editor = db, editor
	s.renames, s.origins, s.links, s.edited, s.opened = nil, nil, nil, nil, nil
	s.info = &ConnectionInfo{Database: name, ServerVersion: version, Path: path, ReadOnly: readOnly, Conn: s.generation}
	return *s.info, nil
}

// openDB opens DuckDB at path. Each connection of the pool is a DuckDB
// connection to the same database: table pages and edits don't wait for a
// long query in the editor.
func openDB(path string, readOnly bool) (*sql.DB, error) {
	dsn := path
	if readOnly {
		dsn += "?access_mode=read_only"
	}
	connector, err := duckdb.NewConnector(dsn, nil)
	if err != nil {
		return nil, err
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(4)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// Close closes the workspace (a workspace in memory loses its tables). The
// next start opens nothing for Files (reopen).
func (s *Service) Close() {
	reopen.Forget(reopenName)
	s.close()
}

// close is Close without forgetting the workspace: SpyDB quits, and its
// next start opens it again.
func (s *Service) close() {
	s.mu.Lock()
	if s.cancelQuery != nil {
		s.cancelQuery()
	}
	s.mu.Unlock()
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

func (s *Service) closeLocked() {
	if s.editor != nil {
		s.editor.Close()
	}
	if s.db != nil {
		s.db.Close()
	}
	s.db, s.editor, s.info, s.runs = nil, nil, nil, nil
}

// ServiceShutdown closes the workspace when SpyDB quits (Wails calls it), so
// a database file is checkpointed and left clean.
func (s *Service) ServiceShutdown() error {
	s.close()
	return nil
}

// ActiveConnection is the open workspace, or nil.
func (s *Service) ActiveConnection() *ConnectionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.info == nil {
		return nil
	}
	info := *s.info
	return &info
}

// connected is the open database, or an error.
func (s *Service) connected() (*sql.DB, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, 0, errors.New("No workspace is open. Open a file first.")
	}
	return s.db, s.generation, nil
}

// SaveAs writes every table and view of the workspace to a new DuckDB
// database file, then opens that file as the workspace: a workspace in
// memory kept. Views on files keep reading those files (by their full path).
func (s *Service) SaveAs(path string) (ConnectionInfo, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return ConnectionInfo{}, errors.New("Choose where to save the database.")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return ConnectionInfo{}, err
	}
	if !strings.EqualFold(filepath.Ext(abs), ".duckdb") && !strings.EqualFold(filepath.Ext(abs), ".ddb") {
		abs += ".duckdb"
	}
	if _, err := os.Stat(abs); err == nil {
		return ConnectionInfo{}, fmt.Errorf("%s is there already: SpyDB doesn't overwrite a file. Choose another name.", filepath.Base(abs))
	}
	db, _, err := s.connected()
	if err != nil {
		return ConnectionInfo{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	conn, err := db.Conn(ctx)
	if err != nil {
		return ConnectionInfo{}, queryError(err)
	}
	var current string
	if err := conn.QueryRowContext(ctx, "SELECT current_database()").Scan(&current); err != nil {
		conn.Close()
		return ConnectionInfo{}, queryError(err)
	}
	steps := []string{
		"ATTACH " + quoteLiteral(abs) + " AS spydb_save",
		"COPY FROM DATABASE " + quoteIdent(current) + " TO spydb_save",
		"DETACH spydb_save",
	}
	for i, st := range steps {
		if _, err := conn.ExecContext(ctx, st); err != nil {
			if i > 0 {
				conn.ExecContext(context.Background(), "DETACH DATABASE IF EXISTS spydb_save")
			}
			conn.Close()
			os.Remove(abs)
			os.Remove(abs + ".wal")
			return ConnectionInfo{}, queryError(err)
		}
	}
	conn.Close()
	return s.OpenDatabase(abs, false)
}

// isDuckDBFile says whether path starts like a DuckDB database (its magic
// bytes "DUCK" at offset 8), so a .db of another program isn't opened.
func isDuckDBFile(path string) bool {
	ok, _ := duckDBHeader(path)
	return ok
}

// duckDBHeader tells if path starts as a DuckDB database does; err when it
// can't be read (on Windows, a database DuckDB has open elsewhere).
func duckDBHeader(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	head := make([]byte, 12)
	n, _ := f.Read(head)
	return n == 12 && string(head[8:12]) == "DUCK", nil
}

func isPermissionError(err error) bool {
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "permission denied") || strings.Contains(msg, "read-only file system") || strings.Contains(msg, "access is denied")
}

func unwrapPathError(err error) error {
	var pe *os.PathError
	if errors.As(err, &pe) {
		return pe.Err
	}
	return err
}

// fileError is an error opening the database at path, said plainly.
func fileError(path string, err error) error {
	msg := err.Error()
	if strings.Contains(msg, "Could not set lock on file") || strings.Contains(msg, "Conflicting lock") {
		return fmt.Errorf("%s is open in another program (or another SpyDB window): DuckDB lets one program write a database at a time. Close it there first.", filepath.Base(path))
	}
	if path == "" {
		return queryError(err)
	}
	return fmt.Errorf("Can't open %s: %s", filepath.Base(path), firstLine(cleanMessage(msg)))
}
