package postgres

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// maxRecent is how many recent connections are remembered.
const maxRecent = 10

// SavedConnection is a connection the user saved by name, or (with an empty
// Name) one from the Recent list. Config includes the password: the user
// chose to keep passwords in this file, which only their account can read.
type SavedConnection struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Config   DBConfig `json:"config"`
	LastUsed int64    `json:"lastUsed"` // Unix milliseconds; 0 if never connected
}

// ConnectionLists is what the connect screen shows.
type ConnectionLists struct {
	Saved  []SavedConnection `json:"saved"`
	Recent []SavedConnection `json:"recent"` // newest first
}

// connectionsFile is connections.json in SpyDB's settings folder (appdata.Path).
func connectionsFile() (string, error) {
	return appdata.Path("connections.json")
}

// SavedConnections returns the saved and recent connections.
func (s *DBService) SavedConnections() (ConnectionLists, error) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	return loadConnections()
}

// SaveConnection adds c to Saved, or updates the saved connection with c.ID.
// The connect screen calls it on every connect that works, so nothing has
// to be saved by hand: with no ID, a saved connection to the same server,
// login and database is updated rather than doubled, keeping its name
// unless c brings one; with no name, a new one is named after its database
// and host ("shop @ db.example").
func (s *DBService) SaveConnection(c SavedConnection) (SavedConnection, error) {
	c.Name = strings.TrimSpace(c.Name)
	if err := c.Config.validate(); err != nil {
		return SavedConnection{}, err
	}

	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	lists, err := loadConnections()
	if err != nil {
		return SavedConnection{}, err
	}
	if c.ID == "" {
		for i := range lists.Saved {
			if sameTarget(lists.Saved[i].Config, c.Config) {
				c.ID = lists.Saved[i].ID
				break
			}
		}
	}
	if c.ID == "" {
		if c.Name == "" {
			c.Name = defaultName(c.Config)
		}
		c.ID = newID()
		lists.Saved = append(lists.Saved, c)
	} else {
		found := false
		for i := range lists.Saved {
			if lists.Saved[i].ID == c.ID {
				if c.Name == "" {
					c.Name = lists.Saved[i].Name
				}
				c.LastUsed = lists.Saved[i].LastUsed
				lists.Saved[i] = c
				found = true
			}
		}
		if !found {
			return SavedConnection{}, errors.New("That saved connection no longer exists.")
		}
	}
	return c, writeConnections(lists)
}

// defaultName names a connection saved without one: its database (or user)
// at its host, as the form suggests.
func defaultName(cfg DBConfig) string {
	what := cfg.Database
	if what == "" {
		what = cfg.User
	}
	if what == "" {
		what = "postgres"
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "localhost"
	}
	if cfg.SSH.Enabled && strings.TrimSpace(cfg.SSH.Host) != "" {
		host += " via " + strings.TrimSpace(cfg.SSH.Host)
	}
	return what + " @ " + host
}

// DeleteConnection removes a saved connection.
func (s *DBService) DeleteConnection(id string) error {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	lists, err := loadConnections()
	if err != nil {
		return err
	}
	kept := lists.Saved[:0]
	for _, c := range lists.Saved {
		if c.ID != id {
			kept = append(kept, c)
		}
	}
	lists.Saved = kept
	return writeConnections(lists)
}

// ClearRecent empties the Recent list.
func (s *DBService) ClearRecent() error {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	lists, err := loadConnections()
	if err != nil {
		return err
	}
	lists.Recent = []SavedConnection{}
	return writeConnections(lists)
}

// recordRecent puts cfg at the top of Recent (one entry per server, user and
// database) and stamps matching saved connections as just used. Errors are
// ignored: Recent is a convenience and must never stop a connect.
func (s *DBService) recordRecent(cfg DBConfig) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	lists, err := loadConnections()
	if err != nil {
		return
	}
	now := time.Now().UnixMilli()
	for i := range lists.Saved {
		if sameTarget(lists.Saved[i].Config, cfg) {
			lists.Saved[i].LastUsed = now
		}
	}
	recent := []SavedConnection{{ID: newID(), Config: cfg, LastUsed: now}}
	for _, c := range lists.Recent {
		if !sameTarget(c.Config, cfg) && len(recent) < maxRecent {
			recent = append(recent, c)
		}
	}
	lists.Recent = recent
	_ = writeConnections(lists)
}

// sameTarget: the same server, login and database, reached the same way
// ("localhost:5432" through an SSH server isn't the local one).
func sameTarget(a, b DBConfig) bool {
	return a.Host == b.Host && a.Port == b.Port && a.User == b.User && a.Database == b.Database && a.SSH.Same(b.SSH)
}

func loadConnections() (ConnectionLists, error) {
	lists := ConnectionLists{Saved: []SavedConnection{}, Recent: []SavedConnection{}}
	path, err := connectionsFile()
	if err != nil {
		return lists, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return lists, nil
	}
	if err != nil {
		return lists, err
	}
	if err := json.Unmarshal(data, &lists); err != nil {
		return lists, fmt.Errorf("%s is damaged: %w", path, err)
	}
	if lists.Saved == nil {
		lists.Saved = []SavedConnection{}
	}
	if lists.Recent == nil {
		lists.Recent = []SavedConnection{}
	}
	return lists, nil
}

// writeConnections replaces the file in one step, readable only by the
// current user, since it holds passwords (see appdata.WritePrivateJSON).
func writeConnections(lists ConnectionLists) error {
	path, err := connectionsFile()
	if err != nil {
		return err
	}
	return appdata.WritePrivateJSON(path, lists)
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
