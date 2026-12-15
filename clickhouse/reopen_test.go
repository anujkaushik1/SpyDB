package clickhouse

import (
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

func TestReopen(t *testing.T) {
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	s := connectForTest(t)
	if _, err := s.SwitchDatabase("default"); err != nil {
		t.Fatal(err)
	}
	var kept Config
	if !reopen.Entry(reopenName, &kept) || kept.Database != "default" {
		t.Fatalf("a switch keeps the database switched to: %+v", kept)
	}
	if _, err := s.SwitchDatabase(testDatabase); err != nil {
		t.Fatal(err)
	}
	_ = s.ServiceShutdown()
	next := &Service{}
	t.Cleanup(next.Disconnect)
	info, err := next.Reopen()
	if err != nil || info == nil || info.Database != testDatabase {
		t.Fatalf("reopen: %+v, %v", info, err)
	}
	next.Disconnect()
	if info, err := (&Service{}).Reopen(); info != nil || err != nil {
		t.Fatalf("after a disconnect: %+v, %v", info, err)
	}
	reopen.Keep(reopenName, Config{Host: "127.0.0.1", Port: 1, Database: "gone"})
	if _, err := (&Service{}).Reopen(); err == nil || !strings.Contains(err.Error(), "Couldn't reopen ClickHouse 127.0.0.1:1/gone") {
		t.Fatalf("a dead server: %v", err)
	}
}
