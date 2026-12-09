package clickhouse

import "testing"

// ConnectionPassword gives the open connection's password, for Copy
// connection string with password; with no connection, an error.
func TestConnectionPasswordNoServer(t *testing.T) {
	s := &Service{}
	if pw, err := s.ConnectionPassword(); err == nil || err.Error() != "Not connected." || pw != "" {
		t.Fatalf("not connected: %q, %v", pw, err)
	}
	cfg := Config{Host: "ch.example", Port: 8443, User: "me", Password: "p@ss:w/rd?", Secure: true}
	s.client, s.cfg = newClient(cfg), cfg // as Connect leaves them
	if pw, err := s.ConnectionPassword(); err != nil || pw != cfg.Password {
		t.Fatalf("connected: %q, %v", pw, err)
	}
}

// Against the ClickHouse of SPYDB_CLICKHOUSE: the connection says if it is
// HTTPS and if it has a password, as the copy needs.
func TestConnectionInfoForCopy(t *testing.T) {
	cfg := testConfig(t)
	s := connectForTest(t)
	info := s.ActiveConnection()
	if info == nil || info.Secure != cfg.Secure || info.HasPassword != (cfg.Password != "") {
		t.Fatalf("info: %+v for host %s", info, cfg.Host)
	}
	if pw, err := s.ConnectionPassword(); err != nil || pw != cfg.Password {
		t.Fatalf("password: %v", err) // never print it
	}
}
