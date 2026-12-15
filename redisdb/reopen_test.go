package redisdb

import (
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

func TestReopen(t *testing.T) {
	isolate(t)
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	host, port := testAddr(t)
	s := &Service{}
	if _, err := s.Connect(Config{Host: host, Port: port, DB: 3}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SwitchDatabase(9); err != nil {
		t.Fatal(err)
	}
	next := &Service{} // the next start (Redis has nothing to close at a quit)
	t.Cleanup(next.Disconnect)
	info, err := next.Reopen()
	if err != nil || info == nil || info.DB != 9 || info.Port != port {
		t.Fatalf("reopen: %+v, %v", info, err)
	}
	s.Disconnect()
	if info, err := (&Service{}).Reopen(); info != nil || err != nil {
		t.Fatalf("after a disconnect: %+v, %v", info, err)
	}
}
