package filesdb

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

func reopenOn(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
}

// A workspace in memory opens again with its files read again; a DuckDB
// database file by its path; nothing after Close, or when the system asked
// SpyDB to open files.
func TestReopenWorkspace(t *testing.T) {
	reopenOn(t)
	dir := t.TempDir()
	sales := writeFile(t, dir, "sales.csv", "id,amount\n1,10\n2,20\n")
	kinds := writeFile(t, dir, "kinds.csv", "k\na\n")

	s := &Service{}
	if _, err := s.AddFiles([]string{sales, kinds}); err != nil {
		t.Fatal(err)
	}
	var e reopenEntry
	if !reopen.Entry(reopenName, &e) || !slices.Equal(e.Files, []string{sales, kinds}) || e.Path != "" {
		t.Fatalf("kept: %+v", e)
	}
	_ = s.ServiceShutdown() // SpyDB quits: the entry stays
	next := &Service{}
	o, err := next.Reopen()
	if err != nil || o == nil || o.Info.Path != "" || len(o.Tables) != 2 {
		t.Fatalf("reopen in memory: %+v, %v", o, err)
	}
	if got := run(t, next, "t", "SELECT sum(amount) FROM sales"); show(got.Results[0].Rows[0][0]) != "30" {
		t.Fatalf("sales read again: %v", got.Results)
	}
	if again, err := next.Reopen(); err != nil || again == nil || again.Info.Conn != o.Info.Conn { // a window reload
		t.Fatalf("reopen while open: %+v, %v", again, err)
	}
	next.Close()
	if reopen.Entry(reopenName, &e) {
		t.Fatal("Close kept the workspace")
	}

	// A DuckDB database file: by its path, even when files were added to it.
	db := filepath.Join(dir, "work.duckdb")
	s = &Service{}
	if _, err := s.OpenDatabase(db, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.OpenFile(kinds); err != nil {
		t.Fatal(err)
	}
	e = reopenEntry{}
	if !reopen.Entry(reopenName, &e) || e.Path != db || len(e.Files) != 0 {
		t.Fatalf("kept database: %+v", e)
	}
	_ = s.ServiceShutdown()
	next = &Service{}
	if o, err := next.Reopen(); err != nil || o == nil || o.Info.Path != db {
		t.Fatalf("reopen database: %+v, %v", o, err)
	}
	_ = next.ServiceShutdown()

	// Started for files (Open with SpyDB): they make the workspace, not the last one.
	started := &Service{}
	started.AddPending(sales)
	if o, err := started.Reopen(); o != nil || err != nil || started.ActiveConnection() != nil {
		t.Fatalf("started with files: %+v, %v", o, err)
	}

	// Gone files: it says so, opens nothing, and tries again next time.
	reopen.Keep(reopenName, reopenEntry{Path: filepath.Join(dir, "gone.duckdb")})
	if _, err := (&Service{}).Reopen(); err == nil || !strings.Contains(err.Error(), "Couldn't reopen gone.duckdb") {
		t.Fatalf("a gone database: %v", err)
	}
	gone := reopenEntry{Files: []string{filepath.Join(dir, "gone.csv")}}
	reopen.Keep(reopenName, gone)
	lost := &Service{}
	if _, err := lost.Reopen(); err == nil || !strings.Contains(err.Error(), "Couldn't reopen your files") || lost.ActiveConnection() != nil {
		t.Fatalf("gone files: %v, %+v", err, lost.ActiveConnection())
	}
	e = reopenEntry{}
	if !reopen.Entry(reopenName, &e) || !slices.Equal(e.Files, gone.Files) {
		t.Fatalf("gone files forgotten: %+v", e)
	}
}
