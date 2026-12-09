package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// A settings folder of the test's own (zoomHome), and the history file in it.
func historyHome(t *testing.T) string {
	t.Helper()
	zoomHome(t)
	path, err := appdata.Path(historyFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

const pgKey = "postgres|app@localhost:5432/shop"
const chKey = "clickhouse|default@localhost:8123/logs"

func add(t *testing.T, h *HistoryService, key, sql string) HistoryEntry {
	t.Helper()
	e, err := h.AddHistory(HistoryEntry{Key: key, Label: "app@localhost", Engine: "postgres", SQL: sql, DurationMs: 12, Rows: 3})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func sqlOf(entries []HistoryEntry) []string {
	out := []string{}
	for _, e := range entries {
		out = append(out, e.SQL)
	}
	return out
}

func TestHistoryAddAndOrder(t *testing.T) {
	path := historyHome(t)
	h := &HistoryService{}
	if page, err := h.History(HistoryQuery{Key: pgKey}); err != nil || page.Total != 0 || len(page.Entries) != 0 {
		t.Fatalf("no file yet: %+v, %v", page, err)
	}
	first := add(t, h, pgKey, "SELECT 1")
	add(t, h, chKey, "SELECT 2")
	add(t, h, pgKey, "SELECT 3")
	if first.ID == "" || first.At == 0 || first.Rows != 3 || first.DurationMs != 12 {
		t.Errorf("the entry as kept: %+v", first)
	}

	page, _ := h.History(HistoryQuery{Key: pgKey})
	if got := strings.Join(sqlOf(page.Entries), ","); got != "SELECT 3,SELECT 1" || page.Total != 2 {
		t.Errorf("one connection, newest first: %q (total %d)", got, page.Total)
	}
	page, _ = h.History(HistoryQuery{})
	if got := strings.Join(sqlOf(page.Entries), ","); got != "SELECT 3,SELECT 2,SELECT 1" {
		t.Errorf("every connection, newest first: %q", got)
	}
	page, _ = h.History(HistoryQuery{Limit: 2})
	if len(page.Entries) != 2 || page.Total != 3 {
		t.Errorf("a limit: %d entries of %d", len(page.Entries), page.Total)
	}

	// Another copy of the service (SpyDB started again) reads the same file.
	page, _ = (&HistoryService{}).History(HistoryQuery{Key: pgKey})
	if got := strings.Join(sqlOf(page.Entries), ","); got != "SELECT 3,SELECT 1" {
		t.Errorf("read again from the file: %q", got)
	}
	// Windows has no file modes: the user's profile keeps the folder theirs.
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("history.json: %v, %v (want readable by you only)", info, err)
	}
}

func TestHistoryRefusesWhatItCantKeep(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	for _, e := range []HistoryEntry{{Key: "", SQL: "SELECT 1"}, {Key: pgKey, SQL: "  \n"}, {Key: strings.Repeat("k", 2000), SQL: "SELECT 1"}} {
		if _, err := h.AddHistory(e); err == nil {
			t.Errorf("kept %+v", e)
		}
	}
}

func TestHistoryEntryCleaned(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	e, err := h.AddHistory(HistoryEntry{Key: pgKey, SQL: "SELECT nope", Rows: -5, Affected: true, DurationMs: -3,
		Error: "\n  relation \"nope\" does not exist\nLINE 1: SELECT nope\n"})
	if err != nil {
		t.Fatal(err)
	}
	if e.Error != `relation "nope" does not exist` || e.Rows != -1 || e.Affected || e.DurationMs != 0 {
		t.Errorf("cleaned: %+v", e)
	}
	long := strings.Repeat("é", maxHistorySQL) // two bytes each
	e, _ = h.AddHistory(HistoryEntry{Key: pgKey, SQL: long})
	if !e.Cut || len(e.SQL) > maxHistorySQL || !strings.HasPrefix(long, e.SQL) || !utf8Valid(e.SQL) {
		t.Errorf("a long statement: cut %v, %d bytes", e.Cut, len(e.SQL))
	}
}

func utf8Valid(s string) bool { return strings.ToValidUTF8(s, "?") == s }

func TestHistoryCap(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	// The file as an older run left it: maxHistory entries already.
	h.load()
	for i := 0; i < maxHistory; i++ {
		h.entries = append(h.entries, HistoryEntry{ID: fmt.Sprint("id", i), Key: pgKey, SQL: fmt.Sprint("SELECT ", i)})
	}
	if err := h.save(); err != nil {
		t.Fatal(err)
	}
	add(t, h, pgKey, "SELECT newest")
	page, _ := (&HistoryService{}).History(HistoryQuery{Key: pgKey, Limit: maxHistory + 10})
	if page.Total != maxHistory || page.Entries[0].SQL != "SELECT newest" || page.Entries[len(page.Entries)-1].SQL != "SELECT 1" {
		t.Errorf("capped at %d, the oldest gone: total %d, newest %q, oldest %q", maxHistory, page.Total, page.Entries[0].SQL, page.Entries[len(page.Entries)-1].SQL)
	}

	// The SQL kept in all is capped too: big statements push out the oldest.
	big := strings.Repeat("x", maxHistorySQL)
	var entries []HistoryEntry
	for i := 0; i < maxHistoryBytes/maxHistorySQL+5; i++ {
		entries = append(entries, HistoryEntry{ID: fmt.Sprint(i), SQL: big})
	}
	entries = capHistory(append([]HistoryEntry{{ID: "small", SQL: "SELECT 1"}}, entries...))
	if len(entries) != maxHistoryBytes/maxHistorySQL || entries[0].ID != "5" || entries[len(entries)-1].ID != fmt.Sprint(maxHistoryBytes/maxHistorySQL+4) {
		t.Errorf("by size: %d entries kept, from %s", len(entries), entries[0].ID)
	}
}

func TestHistorySearch(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	add(t, h, pgKey, "SELECT * FROM orders")
	add(t, h, pgKey, "select count(*) from Customers")
	add(t, h, chKey, "SELECT * FROM ORDERS_daily")
	page, _ := h.History(HistoryQuery{Key: pgKey, Search: "  ORDERS "})
	if got := sqlOf(page.Entries); len(got) != 1 || got[0] != "SELECT * FROM orders" {
		t.Errorf("text anywhere, any case, one connection: %q", got)
	}
	page, _ = h.History(HistoryQuery{Search: "orders"})
	if page.Total != 2 {
		t.Errorf("every connection: %q", sqlOf(page.Entries))
	}
	page, _ = h.History(HistoryQuery{Key: pgKey, Search: "nothing like it"})
	if page.Total != 0 || page.Entries == nil {
		t.Errorf("no match: %+v (want an empty list, not null)", page)
	}
}

func TestHistoryDeleteAndClear(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	a := add(t, h, pgKey, "SELECT 1")
	add(t, h, pgKey, "SELECT 2")
	add(t, h, chKey, "SELECT 3")
	if err := h.DeleteHistory(a.ID); err != nil {
		t.Fatal(err)
	}
	if err := h.DeleteHistory("not-there"); err != nil {
		t.Errorf("an id that isn't there: %v", err)
	}
	page, _ := h.History(HistoryQuery{})
	if got := strings.Join(sqlOf(page.Entries), ","); got != "SELECT 3,SELECT 2" {
		t.Errorf("after a delete: %q", got)
	}
	if err := h.ClearHistory(pgKey); err != nil {
		t.Fatal(err)
	}
	page, _ = (&HistoryService{}).History(HistoryQuery{})
	if got := strings.Join(sqlOf(page.Entries), ","); got != "SELECT 3" {
		t.Errorf("after a clear of one connection, the other's stays: %q", got)
	}
	if err := h.ClearHistory(""); err == nil {
		t.Error("a clear of every connection at once, without a key")
	}
}

func TestHistoryDamagedFile(t *testing.T) {
	path := historyHome(t)
	for _, text := range []string{"not json", `{"entries": 5}`, `[1, 2]`, `{"entries": [{"id": 3}]}`} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		h := &HistoryService{}
		if page, err := h.History(HistoryQuery{}); err != nil || page.Total != 0 {
			t.Errorf("%s: %+v, %v (want no history)", text, page, err)
		}
		// The next run starts the history again.
		add(t, h, pgKey, "SELECT after")
		if page, _ := (&HistoryService{}).History(HistoryQuery{}); page.Total != 1 {
			t.Errorf("%s: then one run kept: %+v", text, page)
		}
	}
	// Entries without an id, a key or SQL are left out; the rest stay.
	os.WriteFile(path, []byte(`{"version":1,"entries":[{"id":"a","key":"k","sql":"SELECT ok"},{"id":"b","key":"","sql":"x"},{"id":"","key":"k","sql":"x"}]}`), 0o600)
	if page, _ := (&HistoryService{}).History(HistoryQuery{}); page.Total != 1 || page.Entries[0].SQL != "SELECT ok" {
		t.Errorf("broken entries: %+v", page)
	}
}

func TestHistoryMasksPasswords(t *testing.T) {
	historyHome(t)
	h := &HistoryService{}
	cases := map[string]string{
		"CREATE ROLE app LOGIN PASSWORD 's3cret'":                           "CREATE ROLE app LOGIN PASSWORD '•••'",
		"alter user app with encrypted password 'it''s'":                    "alter user app with encrypted password '•••'",
		"CREATE USER u IDENTIFIED WITH sha256_password BY 'pw'":             "CREATE USER u IDENTIFIED WITH sha256_password BY '•••'",
		"CREATE USER u IDENTIFIED BY 'pw'":                                  "CREATE USER u IDENTIFIED BY '•••'",
		"SELECT dblink_connect('host=db user=app password=hunter2 port=5')": "SELECT dblink_connect('host=db user=app password=••• port=5')",
		"SELECT * FROM users WHERE password = 'x'":                          "SELECT * FROM users WHERE password = 'x'",
	}
	for in, want := range cases {
		if e, _ := h.AddHistory(HistoryEntry{Key: pgKey, SQL: in}); e.SQL != want {
			t.Errorf("%s:\n got %s\nwant %s", in, e.SQL, want)
		}
	}
	data, _ := os.ReadFile(func() string { p, _ := appdata.Path(historyFile); return p }())
	for _, secret := range []string{"s3cret", "hunter2", "'pw'"} {
		if strings.Contains(string(data), secret) {
			t.Errorf("history.json has %q", secret)
		}
	}
}
