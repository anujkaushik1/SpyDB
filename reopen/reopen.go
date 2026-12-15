// Package reopen keeps which connections are open, so that SpyDB opens them
// again at its next start: after a quit, a restart, an update or a
// reinstall (the settings folder stays). Each database's service keeps its
// own entry: the config it connected with, written when it connects (and
// when it switches database), removed when you disconnect. A quit removes
// nothing. The file is open.json in SpyDB's settings folder, written in one
// step and readable only by you: an entry holds the password, as Recent in
// connections.json does. It also keeps the database shown last (Shown).
//
// Nothing is written until Enable: the tests connect without touching your
// file, and so does a second SpyDB window (it starts with no connections).
package reopen

import (
	"encoding/json"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/anujkaushik1/SpyDB/appdata"
)

const file = "open.json"

var (
	enabled atomic.Bool
	mu      sync.Mutex
)

// doc is the file: {"version": 1, "shown": "postgres", "open": {engine: entry}}.
type doc struct {
	Version int                        `json:"version"`
	Shown   string                     `json:"shown,omitempty"`
	Open    map[string]json.RawMessage `json:"open"`
}

// SetEnabled turns the keeping on (main, in the first window) or off.
func SetEnabled(on bool) { enabled.Store(on) }

// Enabled tells if the connections are kept.
func Enabled() bool { return enabled.Load() }

// Keep makes entry the one engine opens at the next start.
func Keep(engine string, entry any) {
	if !enabled.Load() {
		return
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return
	}
	change(func(d *doc) bool {
		if string(d.Open[engine]) == string(data) {
			return false
		}
		d.Open[engine] = data
		return true
	})
}

// Forget removes engine's entry: you disconnected, so it starts disconnected.
func Forget(engine string) {
	if !enabled.Load() {
		return
	}
	change(func(d *doc) bool {
		if _, ok := d.Open[engine]; !ok {
			return false
		}
		delete(d.Open, engine)
		return true
	})
}

// Entry reads engine's entry into v; false when there is none (or keeping
// is off, or the file is damaged).
func Entry(engine string, v any) bool {
	if !enabled.Load() {
		return false
	}
	mu.Lock()
	raw, ok := read().Open[engine]
	mu.Unlock()
	return ok && json.Unmarshal(raw, v) == nil
}

// Engines lists the engines with an entry, A to Z.
func Engines() []string {
	if !enabled.Load() {
		return []string{}
	}
	mu.Lock()
	d := read()
	mu.Unlock()
	out := make([]string, 0, len(d.Open))
	for engine := range d.Open {
		out = append(out, engine)
	}
	sort.Strings(out)
	return out
}

// SetShown keeps the database the window shows.
func SetShown(engine string) {
	if !enabled.Load() || engine == "" || len(engine) > 32 {
		return
	}
	change(func(d *doc) bool {
		if d.Shown == engine {
			return false
		}
		d.Shown = engine
		return true
	})
}

// Shown is the database the window showed last ("" when none is kept).
func Shown() string {
	if !enabled.Load() {
		return ""
	}
	mu.Lock()
	defer mu.Unlock()
	return read().Shown
}

// change applies edit to the file and writes it when edit says it changed.
// Errors are ignored: reopening is a convenience and never stops a connect.
func change(edit func(*doc) bool) {
	mu.Lock()
	defer mu.Unlock()
	d := read()
	if !edit(&d) {
		return
	}
	if path, err := appdata.Path(file); err == nil {
		_ = appdata.WritePrivateJSON(path, d)
	}
}

// read is the file, or an empty one when it isn't there or is damaged.
func read() doc {
	d := doc{Version: 1}
	if path, err := appdata.Path(file); err != nil || appdata.ReadJSON(path, &d) != nil {
		d = doc{Version: 1}
	}
	if d.Open == nil {
		d.Open = map[string]json.RawMessage{}
	}
	d.Version = 1
	return d
}
