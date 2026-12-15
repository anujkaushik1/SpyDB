package main

import (
	"encoding/json"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/anujkaushik1/SpyDB/appdata"
	"github.com/anujkaushik1/SpyDB/reopen"
)

// SessionService keeps each connection's open tabs on disk, so they come
// back after a restart or an update: session.json in SpyDB's settings
// folder, written in one step and readable only by you. The frontend makes
// the tabs' stored form and reads it back (session.ts): to Go each tab is
// an opaque JSON object. A connection's key is the history's (engine, user,
// host, port and database), never a password or a saved connection's id.
type SessionService struct {
	mu sync.Mutex
}

// SessionState is one connection's tabs, in their order, and the index of
// the active one (-1: none).
type SessionState struct {
	Tabs    []any `json:"tabs"`
	Active  int   `json:"active"`
	SavedAt int64 `json:"savedAt"` // Unix milliseconds
}

const (
	sessionFile        = "session.json"
	maxSessionKeys     = 100     // connections kept; the ones saved longest ago go first
	maxSessionTabs     = 200     // tabs kept of one connection
	maxSessionTabBytes = 1 << 20 // one tab's stored form (its SQL, mostly); a larger tab is not kept
)

// sessionDoc is the file: {"version": 1, "connections": {key: state}}.
type sessionDoc struct {
	Version     int                     `json:"version"`
	Connections map[string]SessionState `json:"connections"`
}

// Session is the kept tabs of one connection: none when there are none, or
// when the file is damaged.
func (s *SessionService) Session(key string) SessionState {
	s.mu.Lock()
	defer s.mu.Unlock()
	state, ok := readSessions().Connections[key]
	if !ok || len(state.Tabs) == 0 {
		return SessionState{Tabs: []any{}, Active: -1}
	}
	return state
}

// SaveSession keeps the tabs of one connection in place of the ones kept
// before. No tabs: the connection's kept tabs go.
func (s *SessionService) SaveSession(key string, state SessionState) error {
	if key == "" || len(key) > maxHistoryKey {
		return errors.New("Those tabs have no connection to keep them under.")
	}
	tabs := make([]any, 0, len(state.Tabs))
	active := -1
	for i, tab := range state.Tabs {
		if len(tabs) == maxSessionTabs {
			break
		}
		if _, isObject := tab.(map[string]any); !isObject {
			continue
		}
		if data, err := json.Marshal(tab); err != nil || len(data) > maxSessionTabBytes {
			continue
		}
		if i == state.Active {
			active = len(tabs)
		}
		tabs = append(tabs, tab)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	doc := readSessions()
	if len(tabs) == 0 {
		if _, ok := doc.Connections[key]; !ok {
			return nil
		}
		delete(doc.Connections, key)
	} else {
		doc.Connections[key] = SessionState{Tabs: tabs, Active: active, SavedAt: time.Now().UnixMilli()}
		dropOldSessions(doc.Connections)
	}
	path, err := appdata.Path(sessionFile)
	if err != nil {
		return err
	}
	return appdata.WritePrivateJSON(path, doc)
}

// readSessions is the file, or an empty one when it isn't there or is damaged.
func readSessions() sessionDoc {
	doc := sessionDoc{Version: 1}
	if path, err := appdata.Path(sessionFile); err == nil && appdata.ReadJSON(path, &doc) != nil {
		doc = sessionDoc{Version: 1}
	}
	if doc.Connections == nil {
		doc.Connections = map[string]SessionState{}
	}
	doc.Version = 1
	return doc
}

// dropOldSessions keeps the maxSessionKeys connections saved last.
func dropOldSessions(all map[string]SessionState) {
	if len(all) <= maxSessionKeys {
		return
	}
	keys := make([]string, 0, len(all))
	for k := range all {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return all[keys[i]].SavedAt > all[keys[j]].SavedAt })
	for _, k := range keys[maxSessionKeys:] {
		delete(all, k)
	}
}

// Reopening is what SpyDB opens at its start (reopen/): the databases with
// a connection open when it quit, and the one the window showed. Empty in
// a second window, and in one started for files (main.go).
type Reopening struct {
	Engines []string `json:"engines"` // postgres, clickhouse, mongo, redis, dynamo, files
	Shown   string   `json:"shown"`   // "" when none is kept
}

// Reopening lists the connections to open at the start. Each database's
// service opens its own (DBService.Reopen and the others): the passwords
// stay in Go.
func (s *SessionService) Reopening() Reopening {
	return Reopening{Engines: reopen.Engines(), Shown: reopen.Shown()}
}

// SetShown keeps the database the window shows, to show it at the next start.
func (s *SessionService) SetShown(engine string) {
	reopen.SetShown(engine)
}
