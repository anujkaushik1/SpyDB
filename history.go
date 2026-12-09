package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// HistoryService keeps every query that you run from SpyDB's editors (a
// query tab, a table tab's </> SQL, a PartiQL tab): its text, when it ran,
// how long it took, the rows it returned or changed, and the first line of
// its error. The frontend records each run (history.ts); SpyDB's own reads
// (table pages, counts, the sidebar's lists) never come here.
//
// Each entry belongs to a connection by its key (engine, user, host, port
// and database: connectionKey in history.ts), never by a password or a
// saved connection's id. So the history stays with the server through a
// rename, and two saved connections to one server share it.
//
// The history is history.json in SpyDB's settings folder, written in one
// step and readable only by you. It keeps the newest maxHistory entries, and
// at most maxHistoryBytes of SQL in all: the oldest go first.
type HistoryService struct {
	mu      sync.Mutex
	entries []HistoryEntry // oldest first
	stamp   fileStamp      // the file as last read or written
	loaded  bool
}

// HistoryEntry is one run.
type HistoryEntry struct {
	ID         string `json:"id"`
	Key        string `json:"key"`        // the connection: "postgres|app@localhost:5432/shop"
	Label      string `json:"label"`      // the connection as shown: "app@localhost:5432/shop"
	Engine     string `json:"engine"`     // postgres, clickhouse or dynamo
	SQL        string `json:"sql"`        // the text as run (a password in it is masked)
	At         int64  `json:"at"`         // when it ran: Unix milliseconds
	DurationMs int64  `json:"durationMs"` // how long it took
	Rows       int64  `json:"rows"`       // rows returned (or changed, with Affected); -1: not known
	Affected   bool   `json:"affected"`   // Rows counts rows changed, not rows returned
	Error      string `json:"error"`      // the first line of the error; "" when it worked
	Cut        bool   `json:"cut"`        // the SQL was too long to keep whole: it stops at maxHistorySQL
}

// HistoryQuery asks for a connection's entries (Key; "" for every
// connection's) that have Search in their SQL (any case; "" for all),
// newest first, at most Limit of them (0: defaultHistoryLimit).
type HistoryQuery struct {
	Key    string `json:"key"`
	Search string `json:"search"`
	Limit  int    `json:"limit"`
}

// HistoryPage is the answer: the entries, and how many match in all.
type HistoryPage struct {
	Entries []HistoryEntry `json:"entries"`
	Total   int            `json:"total"`
}

const (
	historyFile         = "history.json"
	maxHistory          = 5000     // entries kept; the oldest go first
	maxHistoryBytes     = 16 << 20 // SQL kept in all
	maxHistorySQL       = 64 << 10 // SQL kept of one entry
	maxHistoryKey       = 1024
	defaultHistoryLimit = 500
	maxHistoryLimit     = maxHistory
)

// historyDoc is the file: {"version": 1, "entries": [...]}, oldest first.
type historyDoc struct {
	Version int            `json:"version"`
	Entries []HistoryEntry `json:"entries"`
}

// AddHistory keeps one run and returns it as kept (with its id).
func (h *HistoryService) AddHistory(e HistoryEntry) (HistoryEntry, error) {
	if e.Key == "" || len(e.Key) > maxHistoryKey {
		return HistoryEntry{}, errors.New("That run has no connection to keep it under.")
	}
	if strings.TrimSpace(e.SQL) == "" {
		return HistoryEntry{}, errors.New("There is no SQL to keep.")
	}
	e.SQL = maskPasswords(e.SQL)
	if len(e.SQL) > maxHistorySQL {
		e.SQL, e.Cut = cutUTF8(e.SQL, maxHistorySQL), true
	}
	e.Label = cutUTF8(e.Label, 300)
	e.Engine = cutUTF8(e.Engine, 20)
	e.Error = firstLine(e.Error)
	if e.At <= 0 {
		e.At = time.Now().UnixMilli()
	}
	if e.DurationMs < 0 {
		e.DurationMs = 0
	}
	if e.Rows < 0 {
		e.Rows, e.Affected = -1, false
	}
	e.ID = newHistoryID()

	h.mu.Lock()
	defer h.mu.Unlock()
	h.load()
	h.entries = capHistory(append(h.entries, e))
	return e, h.save()
}

// History lists entries, newest first (see HistoryQuery).
func (h *HistoryService) History(q HistoryQuery) (HistoryPage, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = defaultHistoryLimit
	}
	limit = min(limit, maxHistoryLimit)
	search := strings.ToLower(strings.TrimSpace(q.Search))

	h.mu.Lock()
	defer h.mu.Unlock()
	h.load()
	page := HistoryPage{Entries: []HistoryEntry{}}
	for i := len(h.entries) - 1; i >= 0; i-- {
		e := h.entries[i]
		if q.Key != "" && e.Key != q.Key {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(e.SQL), search) {
			continue
		}
		page.Total++
		if len(page.Entries) < limit {
			page.Entries = append(page.Entries, e)
		}
	}
	return page, nil
}

// DeleteHistory forgets one entry. An id that isn't there is no error.
func (h *HistoryService) DeleteHistory(id string) error {
	return h.remove(func(e HistoryEntry) bool { return e.ID == id })
}

// ClearHistory forgets every entry of one connection.
func (h *HistoryService) ClearHistory(key string) error {
	if key == "" {
		return errors.New("Pick the connection whose history to clear.")
	}
	return h.remove(func(e HistoryEntry) bool { return e.Key == key })
}

func (h *HistoryService) remove(gone func(HistoryEntry) bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.load()
	var kept []HistoryEntry
	for _, e := range h.entries {
		if !gone(e) {
			kept = append(kept, e)
		}
	}
	if len(kept) == len(h.entries) {
		return nil
	}
	h.entries = kept
	return h.save()
}

// load reads the file when it changed since the last read or write (another
// copy of SpyDB can write it too). A damaged file reads as no history: the
// next run starts it again.
func (h *HistoryService) load() {
	path, err := appdata.Path(historyFile)
	if err != nil {
		return
	}
	stamp := stampOf(path)
	if h.loaded && stamp == h.stamp {
		return
	}
	h.loaded, h.stamp, h.entries = true, stamp, nil
	var doc historyDoc
	if appdata.ReadJSON(path, &doc) != nil {
		return
	}
	for _, e := range doc.Entries {
		if e.ID != "" && e.Key != "" && e.SQL != "" {
			h.entries = append(h.entries, e)
		}
	}
	h.entries = capHistory(h.entries)
}

func (h *HistoryService) save() error {
	path, err := appdata.Path(historyFile)
	if err != nil {
		return err
	}
	if err := appdata.WritePrivateJSON(path, historyDoc{Version: 1, Entries: h.entries}); err != nil {
		h.loaded = false // read it again next time
		return err
	}
	h.stamp = stampOf(path)
	return nil
}

// capHistory drops the oldest entries past maxHistory, or past
// maxHistoryBytes of SQL in all.
func capHistory(entries []HistoryEntry) []HistoryEntry {
	if len(entries) > maxHistory {
		entries = entries[len(entries)-maxHistory:]
	}
	size, from := 0, len(entries)
	for from > 0 && size+len(entries[from-1].SQL) <= maxHistoryBytes {
		from--
		size += len(entries[from].SQL)
	}
	return entries[from:]
}

// fileStamp tells whether a file changed: its time and size.
type fileStamp struct {
	mod  time.Time
	size int64
}

func stampOf(path string) fileStamp {
	info, err := os.Stat(path)
	if err != nil {
		return fileStamp{}
	}
	return fileStamp{info.ModTime(), info.Size()}
}

func newHistoryID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// firstLine is an error's first line that has text, at most 500 bytes.
func firstLine(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return cutUTF8(line, 500)
		}
	}
	return ""
}

// cutUTF8 is s cut to at most n bytes, never in the middle of a character.
func cutUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// Passwords that SQL can name: CREATE ROLE … PASSWORD 'x' (Postgres),
// IDENTIFIED [WITH …] BY 'x' (ClickHouse), password=x in a connection
// string (dblink). The history keeps '•••' in their place. A comparison
// (WHERE password = 'x') is not a password set, and stays.
var passwordPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(\bpassword\s+)'(?:[^']|'')*'`),
	regexp.MustCompile(`(?i)(\bidentified\s+(?:with\s+\w+\s+)?by\s+)'(?:[^']|'')*'`),
	regexp.MustCompile(`(?i)(\bpassword=)[^\s']+`),
}

func maskPasswords(sql string) string {
	for i, p := range passwordPatterns {
		if i == 2 {
			sql = p.ReplaceAllString(sql, "${1}•••")
		} else {
			sql = p.ReplaceAllString(sql, "${1}'•••'")
		}
	}
	return sql
}
