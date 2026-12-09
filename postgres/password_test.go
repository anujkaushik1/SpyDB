package postgres

import "testing"

// ConnectionPassword gives the open connection's password, for Copy
// connection string with password; with no connection, an error.
func TestConnectionPasswordNotConnected(t *testing.T) {
	s := &DBService{}
	if pw, err := s.ConnectionPassword(); err == nil || err.Error() != "Not connected." || pw != "" {
		t.Fatalf("not connected: %q, %v", pw, err)
	}
}

// Against SPYDB_TEST_DATABASE (a login with no password): the connection
// says it has none, and the password is "". The password kept for the
// open connection is the one ConnectionPassword gives.
func TestConnectionPasswordConnected(t *testing.T) {
	s := connectForTest(t)
	info := s.ActiveConnection()
	if info == nil || info.HasPassword {
		t.Fatalf("info: %+v", info)
	}
	if pw, err := s.ConnectionPassword(); err != nil || pw != "" {
		t.Fatalf("no password: %q, %v", pw, err)
	}
	s.mu.Lock()
	s.cfg.Password = "p@ss:w/rd?"
	s.mu.Unlock()
	if pw, err := s.ConnectionPassword(); err != nil || pw != "p@ss:w/rd?" {
		t.Fatalf("with a password: %q, %v", pw, err)
	}
}
