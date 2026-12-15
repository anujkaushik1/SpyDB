package postgres

import (
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

// The connection open when SpyDB quits opens again at its next start; a
// Disconnect means it doesn't; a server that doesn't answer keeps it for
// the start after.
func TestReopen(t *testing.T) {
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	s := connectForTest(t) // a settings folder of the test's own
	want := s.ActiveConnection()
	var kept DBConfig
	if !reopen.Entry(reopenName, &kept) || kept.Database != want.Database || kept.Host == "" {
		t.Fatalf("kept on connect: %+v", kept)
	}
	if err := s.ServiceShutdown(); err != nil { // SpyDB quits
		t.Fatal(err)
	}
	if !reopen.Entry(reopenName, &kept) {
		t.Fatal("a quit forgot the connection")
	}

	next := &DBService{} // the next start
	t.Cleanup(next.Disconnect)
	info, err := next.Reopen()
	if err != nil || info == nil || info.Database != want.Database || info.User != want.User {
		t.Fatalf("reopen: %+v, %v", info, err)
	}
	if again, err := next.Reopen(); err != nil || again == nil || *again != *info { // a window reload: the same connection
		t.Fatalf("reopen while connected: %+v, %v", again, err)
	}

	next.Disconnect()
	if reopen.Entry(reopenName, &kept) {
		t.Fatal("a disconnect kept the connection")
	}
	if info, err := (&DBService{}).Reopen(); info != nil || err != nil {
		t.Fatalf("after a disconnect: %+v, %v", info, err)
	}

	// A server that doesn't answer: it says which, and tries again next time.
	reopen.Keep(reopenName, DBConfig{Host: "127.0.0.1", Port: 1, User: "nobody", Database: "gone"})
	if _, err := (&DBService{}).Reopen(); err == nil || !strings.Contains(err.Error(), "Couldn't reopen nobody@127.0.0.1:1/gone") {
		t.Fatalf("a dead server: %v", err)
	}
	if !reopen.Entry(reopenName, &kept) || kept.Database != "gone" {
		t.Fatal("a failed reopen forgot the connection")
	}
}
