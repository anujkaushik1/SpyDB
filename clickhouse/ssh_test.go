package clickhouse

import (
	"context"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/anujkaushik1/SpyDB/sshtunnel/sshtest"
)

func isolateHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	t.Setenv("SSH_AUTH_SOCK", "")
}

// fakeHTTPS answers SpyDB's hello the way ClickHouse's HTTPS port does,
// with httptest's own certificate (for 127.0.0.1 and example.com). It
// returns the server, its CA as a PEM file and how many queries it took.
func fakeHTTPS(t *testing.T) (*httptest.Server, string, *atomic.Int32) {
	var queries atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		queries.Add(1)
		if !strings.Contains(string(body), "currentUser()") {
			http.Error(w, "Code: 62. DB::Exception: only the hello here", http.StatusBadRequest)
			return
		}
		io.WriteString(w, "version()\tcurrentUser()\tcurrentDatabase()\nString\tString\tString\n24.8.1\tdefault\tshop\n")
	}))
	t.Cleanup(srv.Close)
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	return srv, ca, &queries
}

func cfgOf(t *testing.T, srv *httptest.Server) Config {
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	return Config{Host: u.Hostname(), Port: port, Secure: true}
}

func TestHTTPSCertificates(t *testing.T) {
	isolateHome(t)
	srv, ca, _ := fakeHTTPS(t)
	s := &Service{}

	// The system's CAs don't know httptest's: refused, with what to do.
	cfg := cfgOf(t, srv)
	if _, err := s.TestConnection(cfg); err == nil || !strings.Contains(err.Error(), "isn't signed by a CA this computer trusts") {
		t.Fatalf("system CAs: %v", err)
	}
	// Its CA file: checked and in.
	withCA := cfg
	withCA.CACert = ca
	if msg, err := s.TestConnection(withCA); err != nil || !strings.Contains(msg, "over HTTPS") || strings.Contains(msg, "not checked") {
		t.Fatalf("with the CA file: %q %v", msg, err)
	}
	// The certificate is for 127.0.0.1, not localhost.
	wrongName := withCA
	wrongName.Host = "localhost"
	if _, err := s.TestConnection(wrongName); err == nil || !strings.Contains(err.Error(), `isn't for "localhost"`) {
		t.Fatalf("wrong host name: %v", err)
	}
	// Not checked: in, and the message says so.
	skip := cfg
	skip.SkipVerify = true
	if msg, err := s.TestConnection(skip); err != nil || !strings.Contains(msg, "certificate not checked") {
		t.Fatalf("skip verify: %q %v", msg, err)
	}
	// A file that isn't a certificate.
	junk := filepath.Join(t.TempDir(), "junk.pem")
	os.WriteFile(junk, []byte("not a certificate"), 0o600)
	bad := cfg
	bad.CACert = junk
	if _, err := s.TestConnection(bad); err == nil || !strings.Contains(err.Error(), "isn't a PEM certificate") {
		t.Fatalf("junk CA: %v", err)
	}
	// Plain HTTP ignores the files (they're for HTTPS only).
	plain := Config{Host: "127.0.0.1", Port: 1, CACert: filepath.Join(t.TempDir(), "missing.pem")}
	if err := plain.validate(); err != nil {
		t.Fatalf("HTTP with a CA path: %v", err)
	}
	if c, _ := plain.tlsConfig(); c != nil {
		t.Fatal("HTTP made a TLS config")
	}
}

// HTTPS through the SSH tunnel: the certificate is still checked against
// the host as typed, though the connection goes through the SSH server.
func TestHTTPSThroughSSH(t *testing.T) {
	isolateHome(t)
	srv, ca, queries := fakeHTTPS(t)
	ssh := sshtest.Start(t, "tunnel", "secret", nil)
	cfg := cfgOf(t, srv)
	cfg.CACert = ca
	cfg.SSH = sshtunnel.Config{Enabled: true, Host: ssh.Host, Port: ssh.Port, User: "tunnel", Password: "secret"}
	// An HTTP proxy in the environment mustn't be used through the tunnel.
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")

	s := &Service{}
	defer s.Disconnect()
	msg, err := s.TestConnection(cfg)
	if err != nil || !strings.Contains(msg, "through tunnel@"+ssh.Host) || !strings.Contains(msg, "keeps its key SHA256:") {
		t.Fatalf("test through SSH: %q %v", msg, err)
	}
	if ssh.Forwards() == 0 {
		t.Fatal("the request didn't go through the SSH server")
	}
	info, err := s.Connect(cfg)
	if err != nil || info.SSH != "tunnel@"+ssh.Host || info.HostKey != "" {
		t.Fatalf("connect: %+v %v", info, err)
	}
	// The SSH connection is lost: the next request signs in again.
	ssh.DropAll()
	time.Sleep(100 * time.Millisecond)
	before := queries.Load()
	if _, err := s.SwitchDatabase("shop"); err != nil {
		t.Fatalf("after the tunnel was lost: %v", err)
	}
	if queries.Load() == before {
		t.Fatal("no request reached the server after the tunnel was lost")
	}
	wrong := cfg
	wrong.SSH.Password = "nope"
	if _, err := s.TestConnection(wrong); err == nil || !strings.Contains(err.Error(), "refused the sign-in") {
		t.Fatalf("wrong SSH password: %v", err)
	}
}

func TestSameTargetAndNameWithSSH(t *testing.T) {
	local := Config{Host: "localhost", Port: 8123, User: "default", Database: "shop"}
	tunnelled := local
	tunnelled.SSH = sshtunnel.Config{Enabled: true, Host: "bastion", User: "ubuntu"}
	if sameTarget(local, tunnelled) {
		t.Fatal("local and tunnelled localhost are the same target")
	}
	if got := defaultName(tunnelled); got != "shop @ localhost via bastion" {
		t.Fatalf("name: %q", got)
	}
	half := Config{Host: "h", Port: 8443, Secure: true, ClientCert: "/x.crt"}
	if half.validate() == nil {
		t.Fatal("a client certificate without its key passed")
	}
}

// Against SPYDB_CLICKHOUSE, through a small SSH server in the test: queries
// run, and a stopped query's KILL QUERY goes through the tunnel too.
func TestSSHTunnelAgainstClickHouse(t *testing.T) {
	direct := connectForTest(t) // skips without SPYDB_CLICKHOUSE
	cfg := direct.cfg
	direct.Disconnect()
	t.Setenv("SSH_AUTH_SOCK", "")
	ssh := sshtest.Start(t, "tunnel", "secret", nil)
	cfg.SSH = sshtunnel.Config{Enabled: true, Host: ssh.Host, Port: ssh.Port, User: "tunnel", Password: "secret"}
	s := &Service{}
	defer s.Disconnect()
	if _, err := s.Connect(cfg); err != nil {
		t.Fatal(err)
	}
	res, err := s.RunQuery(context.Background(), "t", "SELECT 41 + 1")
	if err != nil || len(res.Results) != 1 {
		t.Fatalf("query through the tunnel: %+v %v", res, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	_, err = s.RunQuery(ctx, "t", "SELECT sleepEachRow(1) FROM numbers(30) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0 /* spydb_ssh_kill */")
	cancel()
	if err == nil {
		t.Fatal("the stopped query returned")
	}
	// The KILL went through: the query is gone from the server within a few seconds.
	gone := false
	for i := 0; i < 30 && !gone; i++ {
		time.Sleep(200 * time.Millisecond)
		r, err := s.RunQuery(context.Background(), "t2", "SELECT count() FROM system.processes WHERE query LIKE '%spydb_ssh_kill%' AND query NOT LIKE '%system.processes%'")
		gone = err == nil && len(r.Results) == 1 && len(r.Results[0].Rows) == 1 && r.Results[0].Rows[0][0] != nil && *r.Results[0].Rows[0][0] == "0"
	}
	if !gone {
		t.Fatal("the stopped query still runs on the server: KILL QUERY didn't get through the tunnel")
	}
	ssh.DropAll()
	time.Sleep(100 * time.Millisecond)
	if _, err := s.RunQuery(context.Background(), "t", "SELECT 1"); err != nil {
		t.Fatalf("after the tunnel was lost: %v", err)
	}
}
