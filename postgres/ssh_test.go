package postgres

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/anujkaushik1/SpyDB/sshtunnel/sshtest"
)

func TestConnStringSSL(t *testing.T) {
	dir := t.TempDir()
	ca := filepath.Join(dir, "ca.pem")
	os.WriteFile(ca, []byte("x"), 0o600)
	cases := []struct {
		cfg  DBConfig
		want []string
		not  []string
	}{
		{DBConfig{Host: "h", Port: 5432}, nil, []string{"sslmode", "sslrootcert"}}, // as before: pgx's prefer
		{DBConfig{Host: "h", Port: 5432, SSLMode: "verify-full", SSLRootCert: ca}, []string{"sslmode='verify-full'", "sslrootcert=" + quoteDSNValue(ca)}, nil},
		{DBConfig{Host: "h", Port: 5432, SSLMode: "disable", SSLRootCert: ca}, []string{"sslmode='disable'"}, []string{"sslrootcert"}}, // files don't matter without SSL
	}
	for _, c := range cases {
		got := c.cfg.connString()
		for _, w := range c.want {
			if !strings.Contains(got, w) {
				t.Errorf("%+v: %q lacks %q", c.cfg, got, w)
			}
		}
		for _, n := range c.not {
			if strings.Contains(got, n) {
				t.Errorf("%+v: %q has %q", c.cfg, got, n)
			}
		}
	}
	// ~/ is the home folder, as a shell has it (Windows keeps it in USERPROFILE).
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
	if got := (DBConfig{Host: "h", Port: 1, SSLMode: "require", SSLRootCert: "~/ca.pem"}).connString(); !strings.Contains(got, "sslrootcert="+quoteDSNValue(ca)) {
		t.Errorf("~ not expanded: %q", got)
	}
}

func TestValidateSSLAndSSH(t *testing.T) {
	dir := t.TempDir()
	cert := filepath.Join(dir, "client.crt")
	os.WriteFile(cert, []byte("x"), 0o600)
	base := DBConfig{Host: "h", Port: 5432}
	bad := map[string]DBConfig{
		"unknown mode":          {Host: "h", Port: 5432, SSLMode: "strict"},
		"cert without key":      {Host: "h", Port: 5432, SSLMode: "require", SSLCert: cert},
		"missing CA file":       {Host: "h", Port: 5432, SSLMode: "verify-ca", SSLRootCert: filepath.Join(dir, "nope.pem")},
		"tunnel without a user": {Host: "h", Port: 5432, SSH: sshtunnel.Config{Enabled: true, Host: "bastion"}},
	}
	for name, cfg := range bad {
		if cfg.validate() == nil {
			t.Errorf("%s: passed", name)
		}
	}
	ok := []DBConfig{
		base,
		{Host: "h", Port: 5432, SSLMode: "verify-full", SSLCert: cert, SSLKey: cert},
		{Host: "h", Port: 5432, SSLMode: "disable", SSLRootCert: filepath.Join(dir, "nope.pem")}, // unused without SSL
		{Host: "h", Port: 5432, SSH: sshtunnel.Config{Host: "half typed"}},                       // off: not checked
	}
	for _, cfg := range ok {
		if err := cfg.validate(); err != nil {
			t.Errorf("%+v: %v", cfg, err)
		}
	}
}

// A saved connection through a tunnel to "localhost:5432" is another target
// than the local one: saving one mustn't overwrite the other.
func TestSameTargetAndNameWithSSH(t *testing.T) {
	local := DBConfig{Host: "localhost", Port: 5432, User: "app", Database: "shop"}
	tunnelled := local
	tunnelled.SSH = sshtunnel.Config{Enabled: true, Host: "bastion", Port: 22, User: "ubuntu"}
	if sameTarget(local, tunnelled) {
		t.Fatal("local and tunnelled localhost are the same target")
	}
	again := tunnelled
	again.SSH.Password = "changed"
	again.SSLMode = "require"
	if !sameTarget(tunnelled, again) {
		t.Fatal("a new SSH password or SSL mode made another target")
	}
	if got := defaultName(tunnelled); got != "shop @ localhost via bastion" {
		t.Fatalf("name: %q", got)
	}
}

// Against SPYDB_TEST_DATABASE, through a small SSH server in the test.
func sshForTest(t *testing.T) (*DBService, *sshtest.Server, DBConfig) {
	t.Helper()
	direct := connectForTest(t) // skips without SPYDB_TEST_DATABASE; isolates HOME
	cfg := direct.cfg
	direct.Disconnect()
	srv := sshtest.Start(t, "tunnel", "secret", nil)
	cfg.SSH = sshtunnel.Config{Enabled: true, Host: srv.Host, Port: srv.Port, User: "tunnel", Password: "secret"}
	return &DBService{}, srv, cfg
}

func TestSSHTunnelConnectCancelReconnect(t *testing.T) {
	s, srv, cfg := sshForTest(t)
	defer s.Disconnect()

	// Test: through the tunnel, the host key shown the first time only.
	msg, err := s.TestConnection(cfg)
	if err != nil || !strings.Contains(msg, "through tunnel@"+srv.Host) || !strings.Contains(msg, "keeps its key SHA256:") {
		t.Fatalf("test: %q %v", msg, err)
	}
	if msg, _ := s.TestConnection(cfg); strings.Contains(msg, "keeps its key") {
		t.Fatalf("second test still meets a new key: %q", msg)
	}
	wrong := cfg
	wrong.SSH.Password = "nope"
	if _, err := s.TestConnection(wrong); err == nil || !strings.Contains(err.Error(), "refused the sign-in") {
		t.Fatalf("wrong SSH password: %v", err)
	}

	info, err := s.Connect(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if info.SSH != "tunnel@"+srv.Host || info.HostKey != "" {
		t.Fatalf("info: %+v", info)
	}
	before := srv.Forwards()
	res, err := s.RunQuery(context.Background(), "t", "SELECT 41 + 1")
	if err != nil || len(res.Results) != 1 {
		t.Fatalf("query through the tunnel: %+v %v", res, err)
	}

	// A cancelled query stops at once: pgx's cancel request reaches the
	// server through the tunnel (a new channel), and the editor's session
	// lives on. Without it, pgx would cut the connection after 5 seconds.
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	start := time.Now()
	_, err = s.RunQuery(ctx, "t", "SELECT pg_sleep(20)")
	cancel()
	if err == nil {
		t.Fatal("the cancelled query returned rows")
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("cancel took %s: the cancel request didn't get through", took)
	}
	if srv.Forwards() <= before {
		t.Fatal("no channel for the cancel request")
	}
	time.Sleep(200 * time.Millisecond)
	res, err = s.RunQuery(context.Background(), "t", "SELECT 1")
	if err != nil || res.Reconnected {
		t.Fatalf("after cancel: the session should live on: %+v %v", res, err)
	}

	// The SSH connection is lost (sleep, network change): the next run signs in again and reconnects.
	srv.DropAll()
	time.Sleep(200 * time.Millisecond)
	res, err = s.RunQuery(context.Background(), "t", "SELECT 2")
	if err != nil || !res.Reconnected {
		t.Fatalf("after the tunnel was lost: %+v %v", res, err)
	}
	// Other screens (the pool) work too.
	if _, err := s.ListDatabases(); err != nil {
		t.Fatalf("pool after the tunnel was lost: %v", err)
	}

	// Disconnect closes the tunnel: nothing more goes through it.
	s.Disconnect()
	time.Sleep(300 * time.Millisecond)
	after := srv.Forwards()
	time.Sleep(200 * time.Millisecond)
	if srv.Forwards() != after {
		t.Fatal("something dialled after Disconnect")
	}
}

// Without SSL on the server, require is refused with words that say so.
func TestRequireSSLRefusedByPlainServer(t *testing.T) {
	direct := connectForTest(t)
	cfg := direct.cfg
	var on string
	if err := direct.pool.QueryRow(context.Background(), "SHOW ssl").Scan(&on); err != nil {
		t.Fatal(err)
	}
	direct.Disconnect()
	cfg.SSLMode = "require"
	_, err := (&DBService{}).TestConnection(cfg)
	if on == "on" {
		if err != nil {
			t.Fatalf("the server has SSL, require should work: %v", err)
		}
		return
	}
	if err == nil || !strings.Contains(err.Error(), "doesn't take SSL connections") {
		t.Fatalf("require against a plain server: %v", err)
	}
	cfg.SSLMode = "prefer"
	msg, err := (&DBService{}).TestConnection(cfg)
	if err != nil || !strings.Contains(msg, "without TLS") {
		t.Fatalf("prefer against a plain server: %q %v", msg, err)
	}
}
