package mongodb

import (
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

func TestReopen(t *testing.T) {
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	s, db := testServer(t)
	// testServer connected before the keeping was on: connect again, as the form does.
	var e reopenEntry
	s.mu.Lock()
	cfg := s.cfg
	s.mu.Unlock()
	if _, err := s.Connect(cfg); err != nil {
		t.Fatal(err)
	}
	// Another database of the server: kept without a new connection.
	if _, err := s.SwitchDatabase("spydb_test_other"); err != nil {
		t.Fatal(err)
	}
	if !reopen.Entry(reopenName, &e) || e.Database != "spydb_test_other" {
		t.Fatalf("switch: %+v", e)
	}
	if _, err := s.SwitchDatabase(db.Name()); err != nil {
		t.Fatal(err)
	}
	_ = s.ServiceShutdown()
	if !reopen.Entry(reopenName, &e) {
		t.Fatal("a quit forgot the connection")
	}
	next := &Service{}
	t.Cleanup(next.Disconnect)
	info, err := next.Reopen()
	if err != nil || info == nil || info.Database != db.Name() {
		t.Fatalf("reopen: %+v, %v", info, err)
	}
	next.Disconnect()
	if info, err := (&Service{}).Reopen(); info != nil || err != nil {
		t.Fatalf("after a disconnect: %+v, %v", info, err)
	}
}
