package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
	"github.com/anujkaushik1/SpyDB/reopen"
)

func sessionHome(t *testing.T) string {
	t.Helper()
	zoomHome(t)
	path, err := appdata.Path(sessionFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

// tabsOf is a SessionState's tabs as JSON, to compare.
func tabsOf(s SessionState) string {
	data, _ := json.Marshal(s.Tabs)
	return string(data)
}

func TestSessionSaveAndRead(t *testing.T) {
	path := sessionHome(t)
	s := &SessionService{}
	if got := s.Session(pgKey); len(got.Tabs) != 0 || got.Active != -1 || got.Tabs == nil {
		t.Fatalf("nothing kept: %+v", got)
	}
	tabs := []any{
		map[string]any{"kind": "table", "schema": "public", "name": "orders", "filters": []any{map[string]any{"column": "id", "operator": "eq", "value": "3"}}},
		map[string]any{"kind": "query", "title": "Query 2", "sql": "SELECT 1"},
	}
	if err := s.SaveSession(pgKey, SessionState{Tabs: tabs, Active: 1}); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveSession(chKey, SessionState{Tabs: tabs[:1], Active: 0}); err != nil {
		t.Fatal(err)
	}
	got := (&SessionService{}).Session(pgKey)
	if want := `[{"filters":[{"column":"id","operator":"eq","value":"3"}],"kind":"table","name":"orders","schema":"public"},{"kind":"query","sql":"SELECT 1","title":"Query 2"}]`; tabsOf(got) != want || got.Active != 1 || got.SavedAt == 0 {
		t.Errorf("read back: %s, active %d, saved %d", tabsOf(got), got.Active, got.SavedAt)
	}
	if got := s.Session(chKey); len(got.Tabs) != 1 || got.Active != 0 {
		t.Errorf("another connection's own tabs: %+v", got)
	}
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("session.json: %v, %v (want readable by you only)", info, err)
	}

	// Every tab closed: the connection's kept tabs go; the other's stay.
	if err := s.SaveSession(pgKey, SessionState{Tabs: []any{}, Active: -1}); err != nil {
		t.Fatal(err)
	}
	if got := s.Session(pgKey); len(got.Tabs) != 0 {
		t.Errorf("after all tabs closed: %+v", got)
	}
	if got := s.Session(chKey); len(got.Tabs) != 1 {
		t.Errorf("the other connection lost its tabs: %+v", got)
	}
	data, _ := os.ReadFile(path)
	if strings.Contains(string(data), pgKey) {
		t.Errorf("the closed connection's key is still in the file: %s", data)
	}
	if err := s.SaveSession("", SessionState{Tabs: tabs}); err == nil {
		t.Error("tabs kept without a connection key")
	}
}

func TestSessionLeavesOutWhatItCantKeep(t *testing.T) {
	sessionHome(t)
	s := &SessionService{}
	huge := map[string]any{"kind": "query", "sql": strings.Repeat("x", maxSessionTabBytes)}
	tabs := []any{"not an object", map[string]any{"kind": "query", "sql": "a"}, huge, 5, map[string]any{"kind": "query", "sql": "b"}}
	if err := s.SaveSession(pgKey, SessionState{Tabs: tabs, Active: 4}); err != nil {
		t.Fatal(err)
	}
	got := s.Session(pgKey)
	if tabsOf(got) != `[{"kind":"query","sql":"a"},{"kind":"query","sql":"b"}]` || got.Active != 1 {
		t.Errorf("only objects of a sane size, the active one followed: %s, active %d", tabsOf(got), got.Active)
	}
	// The active one left out: none active.
	s.SaveSession(pgKey, SessionState{Tabs: tabs, Active: 2})
	if got := s.Session(pgKey); got.Active != -1 {
		t.Errorf("active tab left out: active %d", got.Active)
	}
	many := make([]any, maxSessionTabs+20)
	for i := range many {
		many[i] = map[string]any{"kind": "query", "sql": fmt.Sprint(i)}
	}
	s.SaveSession(pgKey, SessionState{Tabs: many, Active: 0})
	if got := s.Session(pgKey); len(got.Tabs) != maxSessionTabs {
		t.Errorf("tabs kept: %d, want %d", len(got.Tabs), maxSessionTabs)
	}
}

func TestSessionKeepsTheConnectionsSavedLast(t *testing.T) {
	sessionHome(t)
	s := &SessionService{}
	tab := []any{map[string]any{"kind": "query", "sql": "x"}}
	for i := 0; i < maxSessionKeys+3; i++ {
		if err := s.SaveSession(fmt.Sprint("postgres|u@h:5432/db", i), SessionState{Tabs: tab, Active: 0}); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(readSessions().Connections); n != maxSessionKeys {
		t.Errorf("%d connections kept, want %d", n, maxSessionKeys)
	}
	if got := s.Session(fmt.Sprint("postgres|u@h:5432/db", maxSessionKeys+2)); len(got.Tabs) != 1 {
		t.Error("the connection saved last is gone")
	}
}

func TestSessionDamagedFile(t *testing.T) {
	path := sessionHome(t)
	s := &SessionService{}
	for _, text := range []string{"not json", `{"connections": [1]}`, `{"connections": {"` + pgKey + `": {"tabs": "x"}}}`, `null`, ``} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := s.Session(pgKey); len(got.Tabs) != 0 || got.Active != -1 {
			t.Errorf("%q: %+v (want nothing kept)", text, got)
		}
		// A save starts the file again.
		if err := s.SaveSession(pgKey, SessionState{Tabs: []any{map[string]any{"kind": "query"}}, Active: 0}); err != nil {
			t.Errorf("%q: %v", text, err)
		}
		if got := s.Session(pgKey); len(got.Tabs) != 1 {
			t.Errorf("%q: then kept: %+v", text, got)
		}
	}
}

// What the start reopens, as the window asks for it: the databases kept
// (reopen/) and the one shown last; nothing while the keeping is off (a
// second window, one started for files).
func TestReopening(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	s := &SessionService{}
	s.SetShown("clickhouse")
	if r := s.Reopening(); len(r.Engines) != 0 || r.Shown != "" {
		t.Fatalf("off: %+v", r)
	}
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	reopen.Keep("postgres", map[string]string{"host": "localhost"})
	reopen.Keep("files", map[string]string{"path": "/tmp/x.duckdb"})
	s.SetShown("files")
	if r := s.Reopening(); !reflect.DeepEqual(r.Engines, []string{"files", "postgres"}) || r.Shown != "files" {
		t.Fatalf("on: %+v", r)
	}
}
