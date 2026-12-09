package postgres

import (
	"strings"
	"testing"
)

// Saved connections in a temporary settings folder: the connect screen
// keeps a working connection by itself, so a save without a name is named,
// the same target again is one entry, and a name renames it.
func TestSaveConnection(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	s := &DBService{}
	lists, err := s.SavedConnections()
	if err != nil || len(lists.Saved) != 0 || len(lists.Recent) != 0 {
		t.Fatalf("empty: %+v %v", lists, err)
	}
	cfg := DBConfig{Host: "db.example", Port: 5432, User: "me", Password: "p", Database: "shop"}
	if _, err := s.SaveConnection(SavedConnection{Name: "x", Config: DBConfig{Host: "", Port: 5432}}); err == nil || !strings.Contains(err.Error(), "host") {
		t.Errorf("an invalid config should not save: %v", err)
	}
	auto, err := s.SaveConnection(SavedConnection{Config: cfg})
	if err != nil || auto.ID == "" || auto.Name != "shop @ db.example" {
		t.Fatalf("no name: %+v %v", auto, err)
	}
	cfg.Password = "p2"
	again, err := s.SaveConnection(SavedConnection{Config: cfg})
	if err != nil || again.ID != auto.ID || again.Name != "shop @ db.example" || again.Config.Password != "p2" {
		t.Errorf("same target again: %+v %v", again, err)
	}
	named, err := s.SaveConnection(SavedConnection{Name: " Prod ", Config: cfg})
	if err != nil || named.ID != auto.ID || named.Name != "Prod" {
		t.Errorf("named: %+v %v", named, err)
	}
	if kept, err := s.SaveConnection(SavedConnection{ID: named.ID, Config: cfg}); err != nil || kept.Name != "Prod" {
		t.Errorf("by id without a name keeps it: %+v %v", kept, err)
	}
	other := cfg
	other.Database = "other"
	if second, err := s.SaveConnection(SavedConnection{Config: other}); err != nil || second.ID == auto.ID || second.Name != "other @ db.example" {
		t.Errorf("another database is another entry: %+v %v", second, err)
	}
	if _, err := s.SaveConnection(SavedConnection{ID: "nope", Name: "x", Config: cfg}); err == nil {
		t.Error("updating a missing id should fail")
	}
	lists, _ = s.SavedConnections()
	if len(lists.Saved) != 2 || lists.Saved[0].Name != "Prod" || lists.Saved[0].Config.Password != "p2" {
		t.Errorf("saved: %+v", lists.Saved)
	}
	s.recordRecent(cfg)
	lists, _ = s.SavedConnections()
	if len(lists.Recent) != 1 || lists.Saved[0].LastUsed == 0 {
		t.Errorf("recent: %+v", lists)
	}
	if err := s.DeleteConnection(lists.Saved[0].ID); err != nil {
		t.Fatal(err)
	}
	if lists, _ = s.SavedConnections(); len(lists.Saved) != 1 || lists.Saved[0].Name != "other @ db.example" {
		t.Errorf("after delete: %+v", lists.Saved)
	}
	if defaultName(DBConfig{User: "me"}) != "me @ localhost" || defaultName(DBConfig{}) != "postgres @ localhost" {
		t.Error("defaultName")
	}
}
